import fs from "fs";
import path from "path";
import crypto from "crypto";
import { execSync, spawn } from "child_process";

const REPOS_ROOT = "C:\\Users\\Home\\repos";
const GH_OWNER = "888znq";
const FB_BASE = "https://system-data-bf026-default-rtdb.asia-southeast1.firebasedatabase.app";
const BP_URL = FB_BASE + "/third_eye_audit/workspace_blueprint.json";
const EV_URL = FB_BASE + "/third_eye_audit/blueprint_events.json";
const HASH_FILE = path.join(REPOS_ROOT, "THIRD_EYE", ".last_blueprint_hash");
const SKIP = new Set([".git","node_modules","build",".gradle",".q_vnext_backups","dist","out",".idea","__pycache__",".next"]);
const CODE_EXT = /\.(html|htm|js|mjs|cjs|ts|tsx|jsx|kt|java|py|css|json|gs|yml|yaml|ps1|sh|xml)$/i;
const TIERS = { Q:"CORE", DEV_HUB:"CORE", THIRD_EYE:"CORE", FFTBOT:"TRADING", DRVBOT:"TRADING", CMP:"TOOLING", THN:"TOOLING" };

function run(cmd) {
  try { return execSync(cmd, { encoding:"utf8", stdio:["ignore","pipe","pipe"], timeout:10000 }).trim(); }
  catch { return ""; }
}

function redact(s) {
  return String(s || "").replace(/gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+|AIza[0-9A-Za-z_-]{20,}|auth=[^&\s"\x27`]+/gi, "[REDACTED]");
}

function walkDir(dir, rel = "", out = []) {
  let ents = [];
  try { ents = fs.readdirSync(dir, { withFileTypes:true }); } catch { return out; }
  for (const e of ents) {
    if (SKIP.has(e.name)) continue;
    const fp = path.join(dir, e.name);
    const rp = rel ? rel + "/" + e.name : e.name;
    if (e.isDirectory()) walkDir(fp, rp, out);
    else {
      let sz = 0;
      try { sz = fs.statSync(fp).size; } catch {}
      out.push({ rp, fp, sz });
    }
  }
  return out;
}

function detectStack(extCnt, name) {
  if (name === "DEV_HUB") return "Google Apps Script";
  if (extCnt[".kt"]) return "Kotlin Android";
  if (extCnt[".mjs"] || extCnt[".js"] >= 3) return "Node / JS Tooling";
  if (extCnt[".html"]) return "Single-File Web App";
  return "Workspace Module";
}

async function fetchGitHubCatalog() {
  const cli = run("gh repo list " + GH_OWNER + " --limit 100 --json name,isPrivate,defaultBranchRef,pushedAt,hasPages,description");
  if (cli) {
    try {
      return JSON.parse(cli).map(r => ({
        name: r.name, isPrivate: !!r.isPrivate, branch: r.defaultBranchRef?.name || "main",
        pushedAt: r.pushedAt || "", hasPages: !!r.hasPages, description: r.description || ""
      }));
    } catch {}
  }
  try {
    const r = await fetch("https://api.github.com/users/" + GH_OWNER + "/repos?per_page=100&sort=updated", { headers: { "User-Agent": "third-eye-sync" } });
    if (r.ok) {
      const j = await r.json();
      return j.map(x => ({
        name: x.name, isPrivate: !!x.private, branch: x.default_branch || "main",
        pushedAt: x.pushed_at || "", hasPages: !!x.has_pages, description: x.description || ""
      }));
    }
  } catch {}
  return [];
}

function installHooks(localDirs) {
  let count = 0;
  const marker = "# THIRD_EYE_AUTO_SYNC";
  const cmdLine = "node \"C:/Users/Home/repos/THIRD_EYE/sync_workspace.mjs\" --quiet --trigger=\"$REPO_NAME\" >/dev/null 2>&1 &";
  for (const name of localDirs) {
    const hooksDir = path.join(REPOS_ROOT, name, ".git", "hooks");
    if (!fs.existsSync(hooksDir)) continue;
    const hookPath = path.join(hooksDir, "post-commit");
    let cur = fs.existsSync(hookPath) ? fs.readFileSync(hookPath, "utf8") : "#!/bin/sh\n";
    if (!cur.includes(marker)) {
      if (!cur.endsWith("\n")) cur += "\n";
      cur += "\n" + marker + "\nREPO_NAME=\"" + name + "\"\n" + cmdLine + "\n";
      fs.writeFileSync(hookPath, cur.replace(/\r\n/g, "\n"), "utf8");
      count++;
    }
  }
  return count;
}

async function buildAndSync(trigger = "manual", quiet = false) {
  const t0 = Date.now();
  const localDirs = fs.existsSync(REPOS_ROOT)
    ? fs.readdirSync(REPOS_ROOT, { withFileTypes:true }).filter(d => d.isDirectory()).map(d => d.name).sort()
    : [];
  const ghList = await fetchGitHubCatalog();
  const ghByKey = new Map(ghList.map(r => [r.name.toLowerCase(), r]));
  const allNames = [...new Set([...localDirs, ...ghList.map(r => r.name)])].sort();
  const apps = {};
  const edges = [];
  const edgeSeen = new Set();
  const addEdge = (from, to, kind, label) => {
    const id = from + "->" + to + ":" + kind;
    if (from === to || edgeSeen.has(id)) return;
    edgeSeen.add(id);
    edges.push({ id: "E" + String(edges.length + 1).padStart(2, "0"), from, to, kind, label });
  };

  for (const name of allNames) {
    const dir = path.join(REPOS_ROOT, name);
    const hasLocal = fs.existsSync(dir);
    const hasGit = hasLocal && fs.existsSync(path.join(dir, ".git"));
    const gh = ghByKey.get(name.toLowerCase()) || null;
    const files = hasLocal ? walkDir(dir) : [];
    const extCnt = {};
    let totalLines = 0;
    const rtdbSet = new Set();
    const linkSet = new Set();
    const symbols = [];
    const topFiles = [];
    let renderUrl = name === "FFTBOT" ? "https://fftbot-8edi.onrender.com" : "";

    for (const f of files) {
      const ext = f.rp.includes(".") ? "." + f.rp.split(".").pop().toLowerCase() : "(none)";
      extCnt[ext] = (extCnt[ext] || 0) + 1;
      if (CODE_EXT.test(f.rp) && f.sz > 0 && f.sz < 350000) {
        let txt = "";
        try { txt = fs.readFileSync(f.fp, "utf8"); } catch { continue; }
        const ls = txt.split(/\r?\n/);
        totalLines += ls.length;
        topFiles.push({ path: f.rp, lines: ls.length, bytes: f.sz });
        if (txt.includes("system-data-bf026-default-rtdb")) rtdbSet.add("/ (system-data-bf026)");
        if (txt.includes("trinity-os-8edd0-default-rtdb")) rtdbSet.add("/ (trinity-os-8edd0)");
        if (txt.includes("fftbot-8edi.onrender.com")) linkSet.add("RENDER");
        (txt.match(/\/[a-zA-Z0-9_\/-]+\.json\b/g) || []).forEach(p => {
          if (!p.startsWith("/src/") && !p.includes("package")) rtdbSet.add(p);
        });
        for (const other of allNames) {
          if (other !== name && other.length >= 2 && new RegExp("\\b" + other + "\\b").test(txt)) linkSet.add(other);
        }
        for (let i = 0; i < ls.length && symbols.length < 24; i++) {
          const m = ls[i].match(/^\s*(?:export\s+)?(?:async\s+)?(?:function|class|object|interface|fun|def)\s+([A-Za-z_][A-Za-z0-9_]{2,})/);
          if (m) symbols.push(f.rp.split("/").pop() + ":" + m[1] + "@L" + (i + 1));
        }
      }
    }
    topFiles.sort((a, b) => b.lines - a.lines);

    const localFull = hasGit ? run("git -C \"" + dir + "\" rev-parse HEAD") : "";
    const localSha = localFull ? localFull.slice(0, 7) : "";
    const localTs = hasGit ? Number(run("git -C \"" + dir + "\" log -1 --format=%ct")) * 1000 : 0;
    const branch = hasGit ? run("git -C \"" + dir + "\" rev-parse --abbrev-ref HEAD") : (gh?.branch || "-");
    const dirty = hasGit ? run("git -C \"" + dir + "\" status -s").split(/\r?\n/).filter(Boolean).length : 0;
    let remoteFull = "";
    if (hasGit && gh) {
      const lsRem = run("git -C \"" + dir + "\" ls-remote origin HEAD");
      remoteFull = (lsRem.split(/\s+/)[0] || "").trim();
    }
    const remoteSha = remoteFull ? remoteFull.slice(0, 7) : "";
    const remoteTs = gh?.pushedAt ? Date.parse(gh.pushedAt) : 0;

    let syncState = "SYNCED";
    if (!hasLocal && gh) syncState = "REMOTE_ONLY";
    else if (hasLocal && !hasGit) syncState = "LOCAL_ONLY";
    else if (hasGit && !gh) syncState = dirty > 0 ? "LOCAL_ONLY_DIRTY" : "LOCAL_ONLY";
    else if (localFull && remoteFull && localFull !== remoteFull) {
      const remAnc = run("git -C \"" + dir + "\" merge-base --is-ancestor " + remoteFull + " HEAD && echo YES");
      const locAnc = run("git -C \"" + dir + "\" merge-base --is-ancestor HEAD " + remoteFull + " && echo YES");
      if (remAnc === "YES") syncState = dirty > 0 ? "LOCAL_AHEAD_DIRTY" : "LOCAL_AHEAD";
      else if (locAnc === "YES") syncState = "REMOTE_AHEAD";
      else syncState = localTs >= remoteTs ? "LOCAL_AHEAD" : "REMOTE_AHEAD";
    } else if (dirty > 0) syncState = "DIRTY";

    const pagesUrl = gh?.hasPages ? "https://" + GH_OWNER + ".github.io/" + name + "/" : "";
    const tier = TIERS[name] || "WEBAPP";
    apps[name] = {
      id: name, tier, stack: detectStack(extCnt, name),
      presence: hasLocal && gh ? "LOCAL+REMOTE" : (hasLocal ? "LOCAL_ONLY" : "REMOTE_ONLY"),
      branch, localSha, remoteSha, dirty, syncState,
      filesCount: files.length, linesCount: totalLines,
      pushedAt: gh?.pushedAt || (localTs ? new Date(localTs).toISOString() : ""),
      pagesUrl, renderUrl, description: redact(gh?.description || ""),
      rtdbPaths: [...rtdbSet].slice(0, 8),
      topFiles: topFiles.slice(0, 10),
      symbols: symbols.slice(0, 20),
      links: [...linkSet]
    };

    if (rtdbSet.size > 0 || name === "FFTBOT" || name === "THIRD_EYE") addEdge(name, "FIREBASE", "rtdb", "RTDB Sync");
    if (renderUrl || linkSet.has("RENDER")) addEdge(name, "RENDER", "http", "Render API");
    for (const target of linkSet) {
      if (target !== "RENDER" && apps[target] || allNames.includes(target)) addEdge(name, target, "ref", "Code Coupling");
    }
    if (name === "Q") {
      for (const other of allNames) if (other !== "Q" && other !== "DEV_HUB") addEdge("Q", other, "patch", "vNext One-Shot Patch");
    }
  }

  const structural = { apps: Object.fromEntries(Object.entries(apps).map(([k, v]) => [k, { ...v, pushedAt: v.pushedAt }])), edges };
  const blueprintHash = crypto.createHash("sha256").update(JSON.stringify(structural)).digest("hex").slice(0, 12);
  const prevHash = fs.existsSync(HASH_FILE) ? fs.readFileSync(HASH_FILE, "utf8").trim() : "";
  const payload = {
    schemaVersion: 2,
    owner: GH_OWNER,
    blueprintHash,
    prevHash,
    changed: blueprintHash !== prevHash,
    trigger,
    syncedAt: Date.now(),
    syncedIso: new Date().toISOString(),
    scanMs: Date.now() - t0,
    stats: {
      totalApps: Object.keys(apps).length,
      totalEdges: edges.length,
      dirtyApps: Object.values(apps).filter(a => a.dirty > 0).map(a => a.id),
      driftApps: Object.values(apps).filter(a => /AHEAD|REMOTE_ONLY/.test(a.syncState)).map(a => a.id + ":" + a.syncState)
    },
    spines: {
      FIREBASE: { id:"FIREBASE", tier:"SPINE", stack:"Firebase RTDB", url: FB_BASE, status:"LIVE" },
      RENDER: { id:"RENDER", tier:"SPINE", stack:"Render Node Host", url:"https://fftbot-8edi.onrender.com", status:"LIVE" }
    },
    apps,
    edges
  };

  const putRes = await fetch(BP_URL, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  });
  const putOk = putRes.ok;
  if (putOk && blueprintHash !== prevHash) {
    fs.writeFileSync(HASH_FILE, blueprintHash, "utf8");
    try {
      await fetch(EV_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ts: Date.now(), trigger, blueprintHash, prevHash,
          totalApps: payload.stats.totalApps, totalEdges: payload.stats.totalEdges,
          drift: payload.stats.driftApps, dirty: payload.stats.dirtyApps
        })
      });
    } catch {}
  }
  if (!quiet) {
    console.log("=== THIRD EYE 1:1 WORKSPACE BLUEPRINT SYNC ===");
    console.log("Hash     : " + blueprintHash + (blueprintHash === prevHash ? " (unchanged)" : " (UPDATED)"));
    console.log("Firebase : HTTP " + putRes.status + " -> " + BP_URL);
    console.log("Coverage : " + payload.stats.totalApps + " apps + 2 spines | " + payload.stats.totalEdges + " live edges | " + payload.scanMs + "ms");
    console.log("Dirty    : " + (payload.stats.dirtyApps.join(", ") || "none"));
    console.log("Drift    : " + (payload.stats.driftApps.join(", ") || "none"));
    for (const a of Object.values(apps)) {
      console.log("  [" + a.tier.padEnd(7) + "] " + a.id.padEnd(10) + " | " + a.syncState.padEnd(17) + " | loc=" + (a.localSha || "-").padEnd(7) + " rem=" + (a.remoteSha || "-").padEnd(7) + " | " + String(a.linesCount).padStart(5) + "L | syms=" + a.symbols.length);
    }
  }
  if (!putOk) process.exit(1);
}

const args = process.argv.slice(2);
const quiet = args.includes("--quiet");
const trigArg = (args.find(a => a.startsWith("--trigger=")) || "").slice(10) || "manual";
if (args.includes("--install-hooks")) {
  const dirs = fs.readdirSync(REPOS_ROOT, { withFileTypes:true }).filter(d => d.isDirectory()).map(d => d.name);
  const added = installHooks(dirs);
  console.log("[OK] Installed post-commit auto-sync hooks in " + added + " local repo(s)");
}
if (args.includes("--watch")) {
  console.log("[WATCH] Non-stop 1:1 workspace file watcher active on " + REPOS_ROOT + " (Ctrl+C to stop)");
  await buildAndSync("watch-boot", false);
  let timer = null;
  fs.watch(REPOS_ROOT, { recursive:true }, (_ev, fname) => {
    if (!fname || /\\(\.git|build|\.gradle|node_modules|\.q_vnext_backups)\\|\.last_blueprint_hash/i.test(fname)) return;
    clearTimeout(timer);
    timer = setTimeout(() => buildAndSync("fs:" + String(fname).split(/[\\/]/)[0], false), 2500);
  });
} else {
  await buildAndSync(trigArg, quiet);
}
