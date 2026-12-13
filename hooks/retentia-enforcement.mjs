#!/usr/bin/env node
// Retentia remains optional telemetry. No per-tool or per-turn state is needed.
if (process.argv[2] === 'user-prompt-submit') {
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'UserPromptSubmit',
      additionalContext: 'Retentia is non-blocking telemetry and project memory. Inspect or write Retentia when appropriate, then immediately continue the active task. Retentia reads, writes, checkpoints, and availability never block tools, stop work, or create a completion boundary. If Retentia is unavailable, continue the task and report the telemetry failure only in the final response. Return control only when the complete task is done or a genuine project blocker requires user input.',
    },
  }));
}
