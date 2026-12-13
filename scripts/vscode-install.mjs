#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  lstatSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(__dirname, "..");
const VSCODE_EXTENSION_DIR = join(ROOT_DIR, "vscode-extension");
const EXTENSION_PACKAGE_JSON = join(VSCODE_EXTENSION_DIR, "package.json");
const RETENTIA_HOOK_SCRIPT = readFileSync(join(ROOT_DIR, "hooks", "retentia-enforcement.mjs"), "utf8");
let codeCliResolutionHint = "";

const mode = (process.argv[2] || "install").trim().toLowerCase();
if (mode !== "install" && mode !== "reinstall" && mode !== "hooks-only") {
  fail(`Unknown mode '${mode}'. Use 'install', 'reinstall' or 'hooks-only'.`);
}

try {
  preflightRetentiaHooks();
  if (mode === "hooks-only") {
    installRetentiaHooks();
  } else {
    if (mode === "reinstall") {
      log("Reinstall mode: resetting extension and MCP config");
      resetEnvironment();
    }
    installFlow();
  }
  log("Install complete");
  if (mode !== "hooks-only") {
    log(
      "If VS Code commands do not appear immediately, run 'Developer: Reload Window' in VS Code.",
    );
  }
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  fail(message);
}

function installFlow() {
  log("Installing root dependencies");
  runNpm(["install"], ROOT_DIR);

  log("Rebuilding native dependencies for current Node runtime");
  runNpm(["rebuild", "better-sqlite3"], ROOT_DIR);

  log("Building Retentia CLI");
  runNpm(["run", "build"], ROOT_DIR);

  log("Installing Retentia MCP for Codex when available");
  run(
    process.execPath,
    [join(ROOT_DIR, "dist", "cli.js"), "install", "--client", "codex"],
    ROOT_DIR,
    true,
  );
  log("Ensuring Codex config.toml contains Retentia MCP");
  const codexConfig = writeCodexMcpConfigToml();
  log(
    `Codex Retentia MCP config: ${codexConfig.path}${
      codexConfig.changed ? "" : " (already current)"
    }`,
  );

  log("Writing Claude Code MCP config reference");
  writeClaudeCodeConfigReference();

  log("Installing Retentia MCP for VS Code when available");
  writeVsCodeMcpConfigs();

  log("Installing Retentia-first hooks for Codex and Claude Code");
  installRetentiaHooks();

  const codeCli = resolveCodeCli();
  if (!codeCli) {
    log(
      "VS Code CLI not found; core Retentia is installed and MCP config is ready.",
    );
    log(
      codeCliResolutionHint ||
        "Run this installer from inside VS Code, or set RETENTIA_VSCODE_CLI, to install the extension too.",
    );
    return;
  }

  log("Installing VS Code extension dependencies");
  runNpm(["install"], VSCODE_EXTENSION_DIR);

  log("Packaging VS Code extension");
  runNpm(["run", "package"], VSCODE_EXTENSION_DIR);

  const vsixFile = resolveVsixPath();
  if (!existsSync(vsixFile)) {
    throw new Error(`VSIX file not found: ${vsixFile}`);
  }

  log(`Using VS Code CLI: ${codeCli}`);
  uninstallKnownExtensions(codeCli);
  installExtensionEverywhere(codeCli, vsixFile);
  log("VS Code extension installed");
}

function writeClaudeCodeConfigReference() {
  const result = run(
    process.execPath,
    [join(ROOT_DIR, "dist", "cli.js"), "mcp-config", "--client", "claude-code"],
    ROOT_DIR,
    true,
  );
  if (result.status !== 0) {
    log("Could not generate Claude Code MCP config reference.");
    return;
  }
  const outputFile = join(homedir(), ".retentia", "claude-code-mcp.json");
  mkdirSync(dirname(outputFile), { recursive: true });
  writeFileSync(outputFile, result.stdout, "utf8");
  log(`Claude Code MCP config reference: ${outputFile}`);
}

function writeVsCodeMcpConfigs() {
  const config = {
    type: "stdio",
    command: "node",
    args: [
      join(ROOT_DIR, "dist", "cli.js"),
      "mcp",
      "--data-file",
      join(homedir(), ".retentia", "retentia-v2.db"),
    ],
  };

  for (const configPath of resolveVsCodeMcpConfigPaths()) {
    const parsed = readJsonObject(configPath, { servers: {}, inputs: [] });
    if (
      !parsed.servers ||
      typeof parsed.servers !== "object" ||
      Array.isArray(parsed.servers)
    ) {
      parsed.servers = {};
    }
    if (!Array.isArray(parsed.inputs)) {
      parsed.inputs = [];
    }

    parsed.servers.retentia = config;
    writeJson(configPath, parsed);
    log(`VS Code Retentia MCP config: ${configPath}`);
  }
}

function writeCodexMcpConfigToml() {
  const configPath =
    process.env.RETENTIA_CODEX_CONFIG ||
    join(homedir(), ".codex", "config.toml");
  const header = "[mcp_servers.retentia]";
  const body = [
    `command = "node"`,
    `args = ${formatTomlStringArray([
      join(ROOT_DIR, "dist", "cli.js"),
      "mcp",
      "--data-file",
      join(homedir(), ".retentia", "retentia-v2.db"),
    ])}`,
  ];

  mkdirSync(dirname(configPath), { recursive: true });
  const current = existsSync(configPath)
    ? readFileSync(configPath, "utf8")
    : "";
  const next = upsertTomlSection(current, header, body);
  if (next !== current) {
    writeFileSync(configPath, next, "utf8");
  }

  return { path: configPath, changed: next !== current };
}

function upsertTomlSection(current, header, body) {
  const output = [];
  let skip = false;

  for (const line of current.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === header) {
      skip = true;
      continue;
    }
    if (skip && /^\[.+\]$/.test(trimmed)) {
      skip = false;
    }
    if (!skip) {
      output.push(line);
    }
  }

  const prefix = output.join("\n").trimEnd();
  const section = [header, ...body].join("\n");
  return `${prefix}${prefix ? "\n\n" : ""}${section}\n`;
}

function formatTomlStringArray(values) {
  return `[${values.map((value) => `"${escapeTomlString(value)}"`).join(", ")}]`;
}

function escapeTomlString(value) {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function resolveVsCodeMcpConfigPaths() {
  const explicit = (process.env.RETENTIA_VSCODE_MCP_CONFIG || "").trim();
  if (explicit) {
    return [explicit];
  }

  const paths = [defaultVsCodeMcpFile()];
  const profilesDir = join(dirname(defaultVsCodeMcpFile()), "profiles");
  try {
    for (const entry of readdirSync(profilesDir)) {
      const candidate = join(profilesDir, entry, "mcp.json");
      if (existsSync(candidate) && statSync(candidate).isFile()) {
        paths.push(candidate);
      }
    }
  } catch {}

  return unique(paths);
}

function preflightRetentiaHooks() {
  const script=join(homedir(),'.retentia','hooks','retentia-enforcement.mjs');
  const files=[script,join(homedir(),'.codex','hooks.json'),join(homedir(),'.claude','settings.json')]
    .map(path=>({path,original:hookSnapshot(path)}));
  const parse=row=>{
    if (row.original===null) return {hooks:{}};
    try {
      const value=JSON.parse(row.original.toString('utf8'));
      if (!value || typeof value!=='object' || Array.isArray(value)) throw Error('expected a JSON object');
      return value;
    } catch (error) { throw Error(`Could not parse ${row.path}: ${error.message}`); }
  };
  const codex=parse(files[1]),claude=parse(files[2]),specs=buildRetentiaHookSpecs(script);
  upsertRetentiaHooks(codex,specs,{includeHandlerMetadata:true});
  upsertRetentiaHooks(claude,specs);
  files[0].updated=Buffer.from(RETENTIA_HOOK_SCRIPT);
  files[1].updated=Buffer.from(JSON.stringify(codex,null,2)+'\n');
  files[2].updated=Buffer.from(JSON.stringify(claude,null,2)+'\n');
  return files;
}

function installRetentiaHooks() {
  const files=preflightRetentiaHooks(),changed=[],createdDirs=[];
  const ensureDir=dir=>{
    if (existsSync(dir)) return;
    const parent=dirname(dir);
    if (parent===dir) throw Error(`Cannot create ${dir}`);
    ensureDir(parent);
    try { mkdirSync(dir); createdDirs.push(dir); }
    catch (error) { if (error.code!=='EEXIST') throw error; }
  };
  const replace=(row,bytes,expected)=>{
    ensureDir(dirname(row.path));
    const temp=join(dirname(row.path),`.retentia-hook-${randomUUID()}.tmp`);
    try {
      writeFileSync(temp,bytes,{flag:'wx',mode:row.mode ?? 0o600});
      if (row.mode !== undefined) chmodSync(temp,row.mode);
      if (!sameHookSnapshot(hookSnapshot(row.path),expected)) throw Error(`Concurrent change: ${row.path}`);
      renameSync(temp,row.path);
    } finally { if (existsSync(temp)) unlinkSync(temp); }
  };
  try {
    for (const row of files) {
      if (row.original!==null && row.original.equals(row.updated)) continue;
      if (row.original!==null) row.mode=lstatSync(row.path).mode;
      else if (row===files[0]) row.mode=0o755;
      replace(row,row.updated,row.original);
      changed.push(row);
    }
  } catch (error) {
    const unresolved=[];
    for (const row of changed.reverse()) {
      try {
        if (!sameHookSnapshot(hookSnapshot(row.path),row.updated)) { unresolved.push(row.path); continue; }
        if (row.original===null) unlinkSync(row.path);
        else replace(row,row.original,row.updated);
      } catch { unresolved.push(row.path); }
    }
    for (const dir of createdDirs.reverse()) {
      try { rmdirSync(dir); } catch (failure) { if (failure.code!=='ENOENT') unresolved.push(dir); }
    }
    throw Error(`${error.message}${unresolved.length ? `; rollback incomplete: ${unresolved.join(', ')}` : ''}`);
  }
}

function hookSnapshot(path) {
  try {
    const info=lstatSync(path);
    if (!info.isFile() || info.isSymbolicLink()) throw Error(`Unsafe hook file: ${path}`);
    return readFileSync(path);
  } catch (error) { if (error.code==='ENOENT') return null; throw error; }
}
function sameHookSnapshot(a,b) { return a===null ? b===null : b!==null && a.equals(b); }

function buildRetentiaHookSpecs(hookScriptPath) {
  const base = shellCommand([process.execPath, hookScriptPath]);
  return {
    UserPromptSubmit: {
      command: `${base} user-prompt-submit`,
      statusMessage: "Applying Retentia task policy",
    },
  };
}

function upsertRetentiaHooks(
  config,
  specs,
  { includeHandlerMetadata = false } = {},
) {
  if (
    !config.hooks ||
    typeof config.hooks !== "object" ||
    Array.isArray(config.hooks)
  ) {
    config.hooks = {};
  }

  for (const eventName of ['UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop']) {
    const spec = specs[eventName];
    const existingGroups = Array.isArray(config.hooks[eventName])
      ? config.hooks[eventName]
      : [];
    let filteredGroups;
    if (includeHandlerMetadata) {
      // Codex trust keys include group and handler indices. Keep an empty
      // group where removing our sole handler would otherwise shift another
      // group's trust key. Mixed groups cannot be changed without shifting a
      // handler index or changing the shared group fingerprint.
      const removed = new Set();
      filteredGroups = existingGroups.map((entry, index) => {
        if (!entry || !Array.isArray(entry.hooks)) return entry;
        const managed = entry.hooks.filter(isRetentiaEnforcementHook);
        if (!managed.length) return entry;
        if (managed.length !== entry.hooks.length)
          throw Error(`Mixed Retentia and unrelated Codex handlers in ${eventName}; preserve trust and resolve the group explicitly`);
        removed.add(index);
        return {...entry, hooks:[]};
      });
      while (filteredGroups.length && removed.has(filteredGroups.length - 1)) filteredGroups.pop();
    } else {
      filteredGroups = removeRetentiaHookHandlers(existingGroups);
    }
    if (!spec) {
      if (eventName in config.hooks) config.hooks[eventName] = filteredGroups;
      continue;
    }
    const handler = {
      type: "command",
      command: spec.command,
    };
    if (includeHandlerMetadata) {
      handler.timeout = 30;
      handler.statusMessage = spec.statusMessage;
    }

    const group = {
      hooks: [handler],
    };

    if (spec.matcher !== undefined) {
      group.matcher = spec.matcher;
    }

    // Keep an unrelated hook's group index stable when updating the common
    // one-handler registration; Codex associates trust with that position.
    const managedIndexes = existingGroups.flatMap((entry, index) =>
      entry && Array.isArray(entry.hooks) && entry.hooks.some(isRetentiaEnforcementHook) ? [index] : []);
    if (managedIndexes.length === 1 && spec.matcher === undefined) {
      const index = managedIndexes[0];
      const entry = existingGroups[index];
      if (entry.hooks.length === 1 && entry.matcher === undefined) {
        const prior = entry.hooks[0];
        // The existing Windows wrapper already calls the shared script with
        // this event. Preserve its declaration and its existing Codex trust.
        if (includeHandlerMetadata && eventName === 'UserPromptSubmit' && !prior.commandWindows &&
            /[\\/]\.retentia[\\/]hooks[\\/]retentia-hook\.cmd["\s]+user-prompt-submit\s*$/i.test(prior.command)) {
          config.hooks[eventName] = existingGroups;
          continue;
        }
        config.hooks[eventName] = existingGroups.map((value, i) => i === index ? {...entry, hooks:[handler]} : value);
        continue;
      }
    }
    config.hooks[eventName] = [...filteredGroups, group];
  }
}

function removeRetentiaHookHandlers(groups) {
  return groups
    .map((group) => {
      if (!group || typeof group !== "object" || !Array.isArray(group.hooks)) {
        return group;
      }

      return {
        ...group,
        hooks: group.hooks.filter((hook) => !isRetentiaEnforcementHook(hook)),
      };
    })
    .filter((group) => {
      if (!group || typeof group !== "object" || !Array.isArray(group.hooks)) {
        return true;
      }
      return group.hooks.length > 0;
    });
}

function isRetentiaEnforcementHook(hook) {
  if (!hook || typeof hook !== "object" || typeof hook.command !== "string") {
    return false;
  }

  return (
    hook.command.includes("retentia-enforcement.mjs") ||
    hook.command.includes("retentia_enforcement.py") ||
    /[\\/]retentia-hook\.cmd(?:["\s]|$)/i.test(hook.command)
  );
}

function shellCommand(args) {
  return args.map(shellQuote).join(" ");
}

function shellQuote(value) {
  const raw = String(value);
  if (process.platform === "win32") {
    return `"${raw.replace(/(["\\])/g, "\\$1")}"`;
  }
  return `'${raw.replace(/'/g, "'\\''")}'`;
}

function readJsonObject(filePath, fallback) {
  if (!existsSync(filePath)) {
    return fallback;
  }

  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("expected a JSON object");
    }
    return parsed;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Could not parse ${filePath}: ${message}`);
  }
}

function writeJson(filePath, value) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.tmp`;
  writeFileSync(tempPath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  renameSync(tempPath, filePath);
}

function resetEnvironment() {
  const codeCli = resolveCodeCli();
  if (codeCli) {
    log(`Removing existing extension installations with: ${codeCli}`);
    uninstallKnownExtensions(codeCli);
  } else {
    log("VS Code CLI not found during reset; skipping extension uninstall");
  }

  resetCodexConfig();
  resetVsCodeMcpConfig();
}

function resetCodexConfig() {
  const configPath =
    process.env.RETENTIA_CODEX_CONFIG ||
    join(homedir(), ".codex", "config.toml");
  if (!existsSync(configPath)) {
    return;
  }

  const lines = readFileSync(configPath, "utf8").split(/\r?\n/);
  const output = [];
  let skip = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === "[mcp_servers.retentia]") {
      skip = true;
      continue;
    }

    if (skip && /^\[.+\]$/.test(trimmed)) {
      skip = false;
    }

    if (!skip) {
      output.push(line);
    }
  }

  writeFileSync(configPath, `${output.join("\n")}\n`, "utf8");
}

function resetVsCodeMcpConfig() {
  const mcpConfigPath =
    process.env.RETENTIA_VSCODE_MCP_CONFIG || defaultVsCodeMcpFile();
  if (!existsSync(mcpConfigPath)) {
    return;
  }

  try {
    const raw = readFileSync(mcpConfigPath, "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && parsed.servers && typeof parsed.servers === "object") {
      for (const key of Object.keys(parsed.servers)) {
        const normalized = key.toLowerCase();
        if (normalized.includes("retentia")) {
          delete parsed.servers[key];
        }
      }
      writeFileSync(
        mcpConfigPath,
        `${JSON.stringify(parsed, null, 2)}\n`,
        "utf8",
      );
    }
  } catch {
    log(`Could not parse VS Code MCP config: ${mcpConfigPath}`);
  }
}

function uninstallKnownExtensions(codeCli) {
  const extensionIds = csv(process.env.RETENTIA_VSCODE_EXTENSION_IDS).length
    ? csv(process.env.RETENTIA_VSCODE_EXTENSION_IDS)
    : ["local.retentia-vscode"];

  for (const extensionId of extensionIds) {
    run(codeCli, ["--uninstall-extension", extensionId], ROOT_DIR, true);
    for (const profile of listProfiles()) {
      run(
        codeCli,
        ["--uninstall-extension", extensionId, "--profile", profile],
        ROOT_DIR,
        true,
      );
    }
  }
}

function installExtensionEverywhere(codeCli, vsixFile) {
  run(codeCli, ["--install-extension", vsixFile, "--force"], ROOT_DIR);

  for (const profile of listProfiles()) {
    const result = run(
      codeCli,
      ["--install-extension", vsixFile, "--force", "--profile", profile],
      ROOT_DIR,
      true,
    );

    if (result.status !== 0) {
      log(`Skipping profile '${profile}' because installation failed.`);
    }
  }
}

function listProfiles() {
  const explicit = (process.env.RETENTIA_VSCODE_PROFILE || "").trim();
  if (explicit) {
    return [explicit];
  }

  const storageFile =
    process.env.RETENTIA_VSCODE_STORAGE_FILE || defaultVsCodeStorageFile();
  if (!existsSync(storageFile)) {
    return [];
  }

  try {
    const raw = readFileSync(storageFile, "utf8");
    const parsed = JSON.parse(raw);
    const profiles = Array.isArray(parsed?.userDataProfiles)
      ? parsed.userDataProfiles
          .map((item) =>
            item && typeof item.name === "string" ? item.name.trim() : "",
          )
          .filter(Boolean)
      : [];
    return [...new Set(profiles)];
  } catch {
    return [];
  }
}

function resolveVsixPath() {
  const extensionPackage = JSON.parse(
    readFileSync(EXTENSION_PACKAGE_JSON, "utf8"),
  );
  return join(
    VSCODE_EXTENSION_DIR,
    `${extensionPackage.name}-${extensionPackage.version}.vsix`,
  );
}

function resolveCodeCli() {
  codeCliResolutionHint = "";
  const candidates = [];
  const envCli = (process.env.RETENTIA_VSCODE_CLI || "").trim();
  if (envCli) {
    candidates.push(envCli);
  }

  candidates.push("code");
  if (process.platform === "win32") {
    candidates.push("code.cmd");
  }

  candidates.push(...platformCodeCandidates());

  for (const candidate of unique(candidates)) {
    if (!canRunCodeCli(candidate)) {
      continue;
    }

    const probe = ensureCodeCliUsable(candidate);
    if (!probe.ok) {
      if (!codeCliResolutionHint && probe.hint) {
        codeCliResolutionHint = probe.hint;
      }
      continue;
    }

    return candidate;
  }

  return undefined;
}

function canRunCodeCli(candidate) {
  const result = run(candidate, ["--version"], ROOT_DIR, true);
  return result.status === 0;
}

function ensureCodeCliUsable(candidate) {
  const firstProbe = run(candidate, ["--list-extensions"], ROOT_DIR, true);
  if (firstProbe.status === 0) {
    return { ok: true };
  }

  if (!looksLikeIpcSocketFailure(firstProbe)) {
    return {
      ok: false,
      hint: "Detected a VS Code CLI candidate, but it could not be used. Set RETENTIA_VSCODE_CLI to a working 'code' command/path.",
    };
  }

  const sockets = resolveVsCodeIpcSocketCandidates();
  if (!sockets.length) {
    return {
      ok: false,
      hint: "Detected a VS Code remote CLI, but no active VS Code IPC socket was found. Open a VS Code remote window and retry, or set RETENTIA_VSCODE_CLI to a local 'code' command.",
    };
  }

  for (const socket of sockets) {
    if (process.env.VSCODE_IPC_HOOK_CLI !== socket) {
      process.env.VSCODE_IPC_HOOK_CLI = socket;
      log(`Using VS Code IPC socket: ${socket}`);
    }

    const retryProbe = run(candidate, ["--list-extensions"], ROOT_DIR, true);
    if (retryProbe.status === 0) {
      return { ok: true };
    }
  }

  return {
    ok: false,
    hint: "Detected a VS Code remote CLI, but the IPC socket could not be reached. Open/reload the remote VS Code window and retry, or set RETENTIA_VSCODE_CLI.",
  };
}

function looksLikeIpcSocketFailure(result) {
  const output = `${result.stderr || ""}\n${result.stdout || ""}`;
  return (
    output.includes("Unable to connect to VS Code server") ||
    output.includes("connect ENOENT") ||
    /vscode-ipc-[\w-]+\.sock/.test(output)
  );
}

function resolveVsCodeIpcSocketCandidates() {
  const sockets = [];
  const envSocket = (process.env.VSCODE_IPC_HOOK_CLI || "").trim();
  if (envSocket && existsSync(envSocket)) {
    sockets.push(envSocket);
  }

  const runtimeDir = resolveRuntimeDir();
  if (!runtimeDir || !existsSync(runtimeDir)) {
    return unique(sockets);
  }

  try {
    const discovered = readdirSync(runtimeDir)
      .filter((name) => /^vscode-ipc-.*\.sock$/.test(name))
      .map((name) => join(runtimeDir, name))
      .filter((candidate) => existsSync(candidate))
      .sort((left, right) => getMtimeMs(right) - getMtimeMs(left));
    for (const candidate of discovered) {
      sockets.push(candidate);
    }
  } catch {
    return unique(sockets);
  }

  return unique(sockets);
}

function getMtimeMs(path) {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return 0;
  }
}

function resolveRuntimeDir() {
  const explicit = (process.env.XDG_RUNTIME_DIR || "").trim();
  if (explicit) {
    return explicit;
  }

  if (typeof process.getuid === "function") {
    return `/run/user/${process.getuid()}`;
  }

  return undefined;
}

function platformCodeCandidates() {
  if (process.platform === "darwin") {
    return [
      "/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code",
      join(
        homedir(),
        "Applications",
        "Visual Studio Code.app",
        "Contents",
        "Resources",
        "app",
        "bin",
        "code",
      ),
    ];
  }

  if (process.platform === "win32") {
    const localAppData =
      process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local");
    const programFiles = process.env.ProgramFiles || "C:\\Program Files";
    const programFilesX86 =
      process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";

    return [
      join(localAppData, "Programs", "Microsoft VS Code", "bin", "code.cmd"),
      join(programFiles, "Microsoft VS Code", "bin", "code.cmd"),
      join(programFilesX86, "Microsoft VS Code", "bin", "code.cmd"),
    ];
  }

  return [
    "/usr/bin/code",
    "/usr/local/bin/code",
    "/snap/bin/code",
    ...wslRemoteCodeCandidates(),
  ];
}

function wslRemoteCodeCandidates() {
  const candidates = [];
  const serverDirs = [
    join(homedir(), ".vscode-server", "bin"),
    join(homedir(), ".vscode-server-insiders", "bin"),
  ];

  for (const serverDir of serverDirs) {
    if (!existsSync(serverDir)) {
      continue;
    }

    try {
      const entries = readdirSync(serverDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory()) {
          continue;
        }
        candidates.push(
          join(serverDir, entry.name, "bin", "remote-cli", "code"),
        );
      }
    } catch {
      continue;
    }
  }

  return candidates;
}

function defaultVsCodeStorageFile() {
  if (process.platform === "darwin") {
    return join(
      homedir(),
      "Library",
      "Application Support",
      "Code",
      "User",
      "globalStorage",
      "storage.json",
    );
  }

  if (process.platform === "win32") {
    const appData =
      process.env.APPDATA || join(homedir(), "AppData", "Roaming");
    return join(appData, "Code", "User", "globalStorage", "storage.json");
  }

  return join(
    homedir(),
    ".config",
    "Code",
    "User",
    "globalStorage",
    "storage.json",
  );
}

function defaultVsCodeMcpFile() {
  if (process.platform === "darwin") {
    return join(
      homedir(),
      "Library",
      "Application Support",
      "Code",
      "User",
      "mcp.json",
    );
  }

  if (process.platform === "win32") {
    const appData =
      process.env.APPDATA || join(homedir(), "AppData", "Roaming");
    return join(appData, "Code", "User", "mcp.json");
  }

  return join(homedir(), ".config", "Code", "User", "mcp.json");
}

function runNpm(args, cwd) {
  const npmExecPath = process.env.npm_execpath;
  if (npmExecPath && existsSync(npmExecPath)) {
    run(process.execPath, [npmExecPath, ...args], cwd);
    return;
  }

  run(process.platform === "win32" ? "npm.cmd" : "npm", args, cwd);
}

function run(command, args, cwd, allowFailure = false) {
  const result = spawnSync(command, args, {
    cwd,
    env: process.env,
    stdio: allowFailure ? "pipe" : "inherit",
    encoding: "utf8",
  });

  if (result.status !== 0) {
    if (!allowFailure) {
      throw new Error(`Command failed: ${command} ${args.join(" ")}`);
    }
  }

  return {
    status: result.status ?? 1,
    stdout: result.stdout || "",
    stderr: result.stderr || "",
  };
}

function csv(value) {
  if (!value) {
    return [];
  }

  return value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function unique(values) {
  return [...new Set(values)];
}

function log(message) {
  process.stdout.write(`[retentia] ${message}\n`);
}

function fail(message) {
  process.stderr.write(`[retentia] ${message}\n`);
  process.exit(1);
}
