import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {readFileSync, mkdtempSync, readdirSync, rmSync} from 'node:fs';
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

test('mixed-group preflight fails before the installed script is written', () => {
  const source = readFileSync('scripts/vscode-install.mjs', 'utf8');
  const orchestration = source.slice(source.indexOf('function preflightRetentiaHooks()'),source.indexOf('function writeRetentiaHookScript()'));
  const functions = source.slice(source.indexOf('function buildRetentiaHookSpecs('),source.indexOf('function shellCommand('));
  let writes = 0;
  const mixed = {hooks:{Stop:[{hooks:[{command:'C:\\Users\\david\\.retentia\\hooks\\retentia-hook.cmd stop'},{command:'other'}]}]}};
  const context = {join, homedir:()=>'/fixture', shellCommand:args=>args.join(' '), process,
    readJsonObject:()=>mixed, writeRetentiaHookScript:()=>{writes++;},
    installCodexHooks:()=>{writes++;}, installClaudeCodeHooks:()=>{writes++;}};
  vm.createContext(context);
  vm.runInContext(functions+'\n'+orchestration,context);
  assert.throws(()=>context.installRetentiaHooks(), /Mixed Retentia/);
  assert.equal(writes,0);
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
