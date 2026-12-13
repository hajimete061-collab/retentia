import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import {existsSync, readFileSync, mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

test('policy remains non-blocking and does not create per-turn state', () => {
  const dir = mkdtempSync(join(tmpdir(), 'retentia-hook-candidate-'));
  try {
    for (const command of ['user-prompt-submit', 'pre-tool-use', 'post-tool-use', 'stop']) {
      const output = execFileSync(process.execPath, ['hooks/retentia-enforcement.mjs', command], {
        input: JSON.stringify({session_id: 'fixture', turn_id: 'fixture'}), encoding: 'utf8',
        env: {...process.env, RETENTIA_HOOK_STATE_DIR: dir},
      });
      if (command === 'user-prompt-submit') assert.match(JSON.parse(output).hookSpecificOutput.additionalContext, /non-blocking/);
      else assert.equal(output, '');
    }
    assert.deepEqual(readdirSync(dir), []);
  } finally { rmSync(dir, {recursive: true, force: true}); }
});

test('installer removes old handlers and preserves unrelated handlers', () => {
  const source = readFileSync('scripts/vscode-install.mjs', 'utf8');
  const functions = source.slice(source.indexOf('function buildRetentiaHookSpecs('), source.indexOf('function shellCommand('));
  const context = {shellCommand: args => args.join(' '), process};
  vm.createContext(context);
  vm.runInContext(functions, context);
  const prior = {hooks: {UserPromptSubmit: [{hooks: [{command: 'C:\\Users\\david\\.retentia\\hooks\\retentia-hook.cmd user-prompt-submit'}]}, {hooks:[{command:'independent-report'}]}], PreToolUse: [{hooks: [{command: 'C:\\Users\\david\\.retentia\\hooks\\retentia-hook.cmd pre-tool-use'}, {command: 'other'}]}], Stop: [{hooks: [{command: '/x/retentia-enforcement.mjs stop'}, {command: 'moonveil'}]}]}};
  context.upsertRetentiaHooks(prior, context.buildRetentiaHookSpecs('/x/retentia-enforcement.mjs'));
  assert.deepEqual(prior.hooks.PreToolUse[0].hooks.map(h => h.command), ['other']);
  assert.deepEqual(prior.hooks.Stop[0].hooks.map(h => h.command), ['moonveil']);
  assert.equal(prior.hooks.UserPromptSubmit.length, 2);
  assert.equal(prior.hooks.UserPromptSubmit[1].hooks[0].command, 'independent-report');
  context.upsertRetentiaHooks(prior, context.buildRetentiaHookSpecs('/x/retentia-enforcement.mjs'));
  assert.equal(prior.hooks.UserPromptSubmit.length, 2);
  assert.equal(prior.hooks.UserPromptSubmit[1].hooks[0].command, 'independent-report');
});

test('Codex migration keeps other trust indices and refuses mixed groups', () => {
  const source = readFileSync('scripts/vscode-install.mjs', 'utf8');
  const functions = source.slice(source.indexOf('function buildRetentiaHookSpecs('), source.indexOf('function shellCommand('));
  const context = {shellCommand: args => args.join(' '), process};
  vm.createContext(context);
  vm.runInContext(functions, context);
  const managed = command => ({hooks:[{command:'C:\\Users\\david\\.retentia\\hooks\\retentia-hook.cmd '+command}]});
  const other = command => ({hooks:[{command}]});
  const config = {hooks:{UserPromptSubmit:[managed('user-prompt-submit'),other('report')],
    PreToolUse:[managed('pre-tool-use'),other('moonveil-pre')],
    PostToolUse:[managed('post-tool-use')], Stop:[managed('stop'),other('report-stop'),other('moonveil-stop')]}};
  context.upsertRetentiaHooks(config, context.buildRetentiaHookSpecs('/x/retentia-enforcement.mjs'), {includeHandlerMetadata:true});
  assert.equal(config.hooks.UserPromptSubmit[0].hooks[0].command,'C:\\Users\\david\\.retentia\\hooks\\retentia-hook.cmd user-prompt-submit');
  assert.equal(config.hooks.UserPromptSubmit[1].hooks[0].command,'report');
  assert.equal(config.hooks.PreToolUse[0].hooks.length,0);
  assert.equal(config.hooks.PreToolUse[1].hooks[0].command,'moonveil-pre');
  assert.equal(config.hooks.PostToolUse.length,0);
  assert.equal(config.hooks.Stop[0].hooks.length,0);
  assert.equal(config.hooks.Stop[1].hooks[0].command,'report-stop');
  assert.equal(config.hooks.Stop[2].hooks[0].command,'moonveil-stop');
  const mixed = {hooks:{Stop:[{hooks:[{command:'C:\\Users\\david\\.retentia\\hooks\\retentia-hook.cmd stop'},{command:'other'}]}]}};
  assert.throws(() => context.upsertRetentiaHooks(mixed, context.buildRetentiaHookSpecs('/x/retentia-enforcement.mjs'), {includeHandlerMetadata:true}), /Mixed Retentia/);
});

test('installer preflight precedes reinstall reset and install flow', () => {
  const source = readFileSync('scripts/vscode-install.mjs', 'utf8').replaceAll('\r\n','\n');
  const entry = source.slice(source.indexOf('try {\n  preflightRetentiaHooks();'),source.indexOf('\nfunction installFlow()'));
  assert.ok(entry.startsWith('try {'), 'installer entry not found');
  let writes = 0;
  const context = {mode:'reinstall', log:()=>{}, preflightRetentiaHooks:()=>{throw Error('mixed fixture');},
    resetEnvironment:()=>{writes++;}, installFlow:()=>{writes++;}, fail:message=>{throw Error(message);}};
  vm.createContext(context);
  assert.throws(()=>vm.runInContext(entry,context), /mixed fixture/);
  assert.equal(writes,0);
});

test('hooks-only runs hook reconciliation without reset or full install', () => {
  const source = readFileSync('scripts/vscode-install.mjs', 'utf8').replaceAll('\r\n','\n');
  const entry = source.slice(source.indexOf('try {\n  preflightRetentiaHooks();'),source.indexOf('\nfunction installFlow()'));
  let preflight = 0, hooks = 0, other = 0;
  const context = {mode:'hooks-only', log:()=>{}, preflightRetentiaHooks:()=>{preflight++;},
    installRetentiaHooks:()=>{hooks++;}, resetEnvironment:()=>{other++;}, installFlow:()=>{other++;},
    fail:message=>{throw Error(message);}};
  vm.createContext(context);
  vm.runInContext(entry,context);
  assert.equal(preflight,1); assert.equal(hooks,1); assert.equal(other,0);
});

test('hooks-only installs in an isolated Windows home without touching other settings', {skip:process.platform!=='win32'}, () => {
  const home=mkdtempSync(join(tmpdir(),'retentia-hooks-only-'));
  try {
    const env={...process.env,USERPROFILE:home};
    const actualHome=execFileSync(process.execPath,['-e',"process.stdout.write(require('node:os').homedir())"],{env,encoding:'utf8'});
    assert.equal(actualHome.toLowerCase(),home.toLowerCase());
    mkdirSync(join(home,'.codex')); mkdirSync(join(home,'.claude'));
    const wrapper='C:\\Users\\fixture\\.retentia\\hooks\\retentia-hook.cmd';
    const group=command=>({hooks:[{type:'command',command}]});
    const codex={hooks:{UserPromptSubmit:[group(wrapper+' user-prompt-submit'),group('echo report')],
      PreToolUse:[group(wrapper+' pre-tool-use'),group('echo moonveil')],Stop:[group(wrapper+' stop'),group('echo closeout')]}};
    writeFileSync(join(home,'.codex','hooks.json'),JSON.stringify(codex));
    const claude={unrelated:{keep:true},hooks:{Stop:[group('echo custom')]}};
    writeFileSync(join(home,'.claude','settings.json'),JSON.stringify(claude));
    execFileSync(process.execPath,['scripts/vscode-install.mjs','hooks-only'],{env,encoding:'utf8'});
    const actual=JSON.parse(readFileSync(join(home,'.codex','hooks.json'),'utf8'));
    assert.deepEqual(actual.hooks.UserPromptSubmit[1],codex.hooks.UserPromptSubmit[1]);
    assert.deepEqual(actual.hooks.PreToolUse[1],codex.hooks.PreToolUse[1]);
    assert.deepEqual(actual.hooks.Stop[1],codex.hooks.Stop[1]);
    assert.equal(actual.hooks.PreToolUse[0].hooks.length,0);
    assert.equal(actual.hooks.Stop[0].hooks.length,0);
    assert.equal(readFileSync(join(home,'.retentia','hooks','retentia-enforcement.mjs'),'utf8'),readFileSync('hooks/retentia-enforcement.mjs','utf8'));
    assert.deepEqual(JSON.parse(readFileSync(join(home,'.claude','settings.json'),'utf8')).unrelated,claude.unrelated);
    assert.deepEqual(readdirSync(join(home,'.codex')).sort(),['hooks.json']);
  } finally { rmSync(home,{recursive:true,force:true}); }
});

test('hooks-only preflights Claude and rolls back only unchanged files', {skip:process.platform!=='win32'}, () => {
  for (const scenario of ['invalid-claude','mixed-codex','write-failure','existing-script','concurrent-change']) {
    const home=mkdtempSync(join(tmpdir(),'retentia-rollback-'));
    try {
      const env={...process.env,USERPROFILE:home};
      const actual=execFileSync(process.execPath,['-e',"process.stdout.write(require('node:os').homedir())"],{env,encoding:'utf8'});
      assert.equal(actual.toLowerCase(),home.toLowerCase());
      mkdirSync(join(home,'.codex')); mkdirSync(join(home,'.claude'));
      const codex=join(home,'.codex','hooks.json'),claude=join(home,'.claude','settings.json');
      const script=join(home,'.retentia','hooks','retentia-enforcement.mjs');
      const originalCodex=scenario==='mixed-codex' ? JSON.stringify({hooks:{Stop:[{hooks:[{command:'C:\\Users\\fixture\\.retentia\\hooks\\retentia-hook.cmd stop'},{command:'unrelated'}]}]}}) : '{"hooks":{},"keep":"codex"}';
      const originalClaude='{"hooks":{},"keep":"claude"}';
      writeFileSync(codex,originalCodex);
      writeFileSync(claude,scenario==='invalid-claude' ? '{invalid' : originalClaude);
      if (scenario==='existing-script') { mkdirSync(join(home,'.retentia','hooks'),{recursive:true}); writeFileSync(script,'prior script'); }
      if (!['invalid-claude','mixed-codex'].includes(scenario)) {
        const preload=join(home,'inject.cjs');
        writeFileSync(preload,`const fs=require('node:fs');const {syncBuiltinESMExports}=require('node:module');const rename=fs.renameSync;let n=0;fs.renameSync=(a,b)=>{if(++n===3){if(process.env.MS465_CONCURRENT)fs.writeFileSync(process.env.MS465_CONCURRENT,'concurrent edit');throw Error('injected later write failure');}return rename(a,b);};syncBuiltinESMExports();`);
        env.NODE_OPTIONS='--require='+preload;
        if (scenario==='concurrent-change') env.MS465_CONCURRENT=codex;
      }
      const result=spawnSync(process.execPath,['scripts/vscode-install.mjs','hooks-only'],{env,encoding:'utf8'});
      assert.notEqual(result.status,0,result.stdout+result.stderr);
      assert.match(result.stderr,scenario==='invalid-claude'?/Could not parse/:scenario==='mixed-codex'?/Mixed Retentia/:/injected later write failure/);
      assert.equal(readFileSync(codex,'utf8'),scenario==='concurrent-change'?'concurrent edit':originalCodex);
      assert.equal(readFileSync(claude,'utf8'),scenario==='invalid-claude'?'{invalid':originalClaude);
      if (scenario==='existing-script') assert.equal(readFileSync(script,'utf8'),'prior script');
      else assert.equal(existsSync(script),false);
      if (scenario==='concurrent-change') assert.match(result.stderr,/rollback incomplete/);
    } finally { rmSync(home,{recursive:true,force:true}); }
  }
});
