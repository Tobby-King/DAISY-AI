#!/usr/bin/env node
import { Command } from 'commander';
import inquirer from 'inquirer';
import chalk from 'chalk';
import * as path from 'path';
import { Agent } from '../core/agent';
import { detectProject } from '../core/context';
import { checkpointWarning, describeStatus, gitDiff, gitStatus } from '../core/git';
import { isWeakAtTools, OllamaClient, resolveHost, suggestModels } from '../core/ollama';
import { isSafeCommand } from '../core/permissions';
import { previewEdit } from '../core/tools';
import {
  AgentEvents,
  Approvals,
  DaisyConfig,
  DEFAULT_CONFIG,
  EditRequest,
  Mode,
  ToolCall,
} from '../core/types';

const workspaceRoot = process.cwd();

function loadConfig(): DaisyConfig {
  return {
    ...DEFAULT_CONFIG,
    ollamaHost: resolveHost(),
    codingModel: process.env.DAISY_CODING_MODEL ?? '',
    reasoningModel: process.env.DAISY_REASONING_MODEL ?? '',
    maxToolActions: Number(process.env.DAISY_MAX_TOOL_ACTIONS ?? DEFAULT_CONFIG.maxToolActions),
    contextTokens: Number(process.env.DAISY_CONTEXT_TOKENS ?? DEFAULT_CONFIG.contextTokens),
    keepAlive: process.env.DAISY_KEEP_ALIVE || DEFAULT_CONFIG.keepAlive,
  };
}

/* ------------------------------------------------------------ approvals */

function colourDiff(diff: string): string {
  return diff
    .split('\n')
    .map((line) => {
      if (line.startsWith('+')) return chalk.green(line);
      if (line.startsWith('-')) return chalk.red(line);
      if (line.startsWith('  ...')) return chalk.gray(line);
      return chalk.dim(line);
    })
    .join('\n');
}

const cliApprovals: Approvals = {
  async approveEdit(req: EditRequest) {
    const [header, ...rest] = previewEdit(req).split('\n\n');
    console.log('\n' + chalk.bold(header));
    console.log(colourDiff(rest.join('\n\n')));
    const { yes } = await inquirer.prompt<{ yes: boolean }>([
      { type: 'confirm', name: 'yes', message: 'Approve this change?', default: false },
    ]);
    return yes;
  },
  async approveCommand(command: string, reason: string) {
    console.log('\n' + chalk.bold(`Command: ${command}`));
    console.log(chalk.dim(`Reason: ${reason}${isSafeCommand(command) ? ' (recognised validation command)' : ''}`));
    const { yes } = await inquirer.prompt<{ yes: boolean }>([
      { type: 'confirm', name: 'yes', message: 'Run this command?', default: false },
    ]);
    return yes;
  },
};

/* --------------------------------------------------------------- output */

function makeEvents(): AgentEvents {
  let streaming = false;
  checks = [];
  const events: AgentEvents = {
    onToken(token) {
      if (!streaming) {
        process.stdout.write(chalk.magenta('\nDaisy: '));
        streaming = true;
      }
      process.stdout.write(token);
    },
    onNotice(text) {
      console.log(chalk.yellow(`\n! ${text}`));
      streaming = false;
    },
    onToolStart(call: ToolCall) {
      const detail =
        (call.args.path as string) ||
        (call.args.query as string) ||
        (call.args.command as string) ||
        (call.args.glob as string) ||
        '';
      console.log(chalk.cyan(`\n· ${call.tool}${detail ? ` ${detail}` : ''}`));
      streaming = false;
    },
    onToolEnd(call, result) {
      if (call.tool === 'run_command') {
        checks.push({ command: String(call.args.command ?? ''), passed: result.success });
        if (result.success) console.log(chalk.dim(String(result.data ?? '')));
      }
      if (!result.success) console.log(chalk.red(`  ${result.error}`));
    },
  };
  return events;
}

/** Commands run during the current request, reported in the summary. */
let checks: Array<{ command: string; passed: boolean }> = [];

async function reportCompletion(agent: Agent, changedFiles: string[]): Promise<void> {
  if (changedFiles.length === 0 && checks.length === 0) return;
  console.log('\n' + chalk.bold.green('Completed'));

  if (changedFiles.length) {
    console.log('\nChanged files:');
    for (const file of changedFiles) console.log(`- ${path.relative(workspaceRoot, file)}`);
    agent.invalidateProject();
  }

  if (checks.length) {
    console.log('\nChecks:');
    for (const check of checks) {
      console.log(`- ${check.command}: ${check.passed ? chalk.green('passed') : chalk.red('failed')}`);
    }
  }

  const status = await gitStatus(workspaceRoot);
  if (status.success && status.data?.isRepo) {
    console.log(chalk.dim('\nReview the Git diff before committing (daisy diff).'));
  }
}

async function warnIfDirty(): Promise<void> {
  const warning = await checkpointWarning(workspaceRoot);
  if (warning) console.log(chalk.yellow(`! ${warning}`));
}

/* --------------------------------------------------------- shared setup */

async function buildAgent(mode: Mode): Promise<Agent | null> {
  const config = loadConfig();
  const agent = new Agent({ workspaceRoot, config, approvals: cliApprovals, mode });

  if (!(await agent.ollama.isRunning())) {
    console.error(chalk.red(`Cannot reach Ollama at ${agent.ollama.host}.`));
    console.error('Start it with "ollama serve", or install it from https://ollama.com/download.');
    return null;
  }

  const models = await agent.ollama.listModels();
  if (!models.success) {
    console.error(chalk.red(models.error!));
    return null;
  }
  const suggested = suggestModels(models.data!);
  agent.setConfig({
    ...config,
    codingModel: config.codingModel || suggested.coding,
    reasoningModel: config.reasoningModel || suggested.reasoning,
  });
  return agent;
}

async function runOnce(mode: Mode, prompt: string): Promise<void> {
  const agent = await buildAgent(mode);
  if (!agent) process.exitCode = 1;
  if (!agent) return;
  if (mode === 'build') await warnIfDirty();

  try {
    const result = await agent.run(prompt, { mode }, makeEvents());
    if (result.text) console.log('\n');
    await reportCompletion(agent, result.changedFiles);
  } catch (err) {
    console.error(chalk.red(`\n${(err as Error).message}`));
    process.exitCode = 1;
  }
}

/* ---------------------------------------------------------- interactive */

async function header(agent: Agent, mode: Mode): Promise<void> {
  const project = await detectProject(workspaceRoot);
  const model = await agent.resolveModel(mode).catch(() => 'unavailable');
  console.log(chalk.bold.magenta('\nDAISY AI'));
  console.log(chalk.dim('Local coding assistant powered by Ollama\n'));
  console.log(`Workspace:  ${workspaceRoot}`);
  console.log(`Mode:       ${mode === 'plan' ? 'Plan' : 'Build'}`);
  console.log(`Model:      ${model}`);
  console.log(`Git status: ${project.git}`);
  console.log(chalk.dim('\nType /help for commands, /exit to quit.\n'));
}

async function chooseModel(agent: Agent, mode: Mode): Promise<void> {
  const models = await agent.ollama.listModels();
  if (!models.success) {
    console.log(chalk.red(models.error!));
    return;
  }
  const { choice } = await inquirer.prompt<{ choice: string }>([
    {
      type: 'list',
      name: 'choice',
      message: `Model for ${mode} mode`,
      choices: models.data!.map((m) => m.name),
    },
  ]);
  agent.setConfig(
    mode === 'plan'
      ? { ...agent.config, reasoningModel: choice }
      : { ...agent.config, codingModel: choice },
  );
  console.log(chalk.green(`Model set to ${choice}.`));
  if (isWeakAtTools(choice)) {
    console.log(
      chalk.yellow(
        `! ${choice} is a reasoning-style model. In testing these ignore DAISY's tools and\n` +
          '  answer from memory, which produces confident but wrong answers. Prefer an instruct\n' +
          '  or coder model for investigation.',
      ),
    );
  }
}

/** Explicit signature keeps inquirer's generics from inferring circularly. */
async function askInput(message: string): Promise<string> {
  const answer = await inquirer.prompt<{ input: string }>([{ type: 'input', name: 'input', message }]);
  return answer.input ?? '';
}

async function interactive(): Promise<void> {
  let mode: Mode = 'plan';
  const agent = await buildAgent(mode);
  if (!agent) {
    process.exitCode = 1;
    return;
  }
  await header(agent, mode);

  for (;;) {
    const prompt: string = (await askInput(chalk.magenta(`daisy(${mode})>`))).trim();
    if (!prompt) continue;

    if (prompt.startsWith('/')) {
      const [cmd, ...rest] = prompt.slice(1).split(/\s+/);
      switch (cmd) {
        case 'exit':
        case 'quit':
          return;
        case 'help':
          console.log(
            [
              '/mode plan|build   switch agent mode',
              '/model             choose the model for the current mode',
              '/status            project and Git status',
              '/diff              show the Git diff',
              '/clear             clear conversation history',
              '/exit              quit',
            ].join('\n'),
          );
          break;
        case 'mode': {
          const next = rest[0];
          if (next === 'plan' || next === 'build') {
            mode = next;
            agent.mode = next;
            console.log(chalk.green(`Mode: ${next}`));
          } else {
            console.log(chalk.yellow('Usage: /mode plan|build'));
          }
          break;
        }
        case 'model':
          await chooseModel(agent, mode);
          break;
        case 'status': {
          agent.invalidateProject();
          const project = await detectProject(workspaceRoot);
          console.log(`Workspace: ${workspaceRoot}\nType: ${project.kind}\nGit: ${project.git}`);
          break;
        }
        case 'diff': {
          const diff = await gitDiff(workspaceRoot);
          console.log(diff.success ? colourDiff(diff.data!) : chalk.red(diff.error!));
          break;
        }
        case 'clear':
          agent.clearHistory();
          console.log(chalk.green('History cleared.'));
          break;
        default:
          console.log(chalk.yellow(`Unknown command "/${cmd}". Try /help.`));
      }
      continue;
    }

    if (mode === 'build') await warnIfDirty();
    try {
      const result = await agent.run(prompt, { mode }, makeEvents());
      console.log('\n');
      await reportCompletion(agent, result.changedFiles);
    } catch (err) {
      console.error(chalk.red(`${(err as Error).message}`));
    }
  }
}

/* ------------------------------------------------------------- commands */

const program = new Command();

program
  .name('daisy')
  .description('DAISY AI — local coding assistant powered by Ollama')
  .version('0.1.0');

program
  .command('ask <prompt>')
  .description('Ask a read-only question about this project')
  .action((prompt: string) => runOnce('plan', prompt));

program
  .command('plan <prompt>')
  .description('Create an implementation plan without changing files')
  .action((prompt: string) => runOnce('plan', prompt));

program
  .command('run <prompt>')
  .description('Make changes (every edit and command requires approval)')
  .action((prompt: string) => runOnce('build', prompt));

program
  .command('models')
  .description('List installed Ollama models')
  .action(async () => {
    const client = new OllamaClient();
    if (!(await client.isRunning())) {
      console.error(chalk.red(`Cannot reach Ollama at ${client.host}. Start it with "ollama serve".`));
      process.exitCode = 1;
      return;
    }
    const models = await client.listModels();
    if (!models.success) {
      console.error(chalk.red(models.error!));
      process.exitCode = 1;
      return;
    }
    const suggested = suggestModels(models.data!);
    console.log(chalk.bold(`Models installed on ${client.host}:\n`));
    for (const m of models.data!) {
      const tags = [
        m.name === suggested.coding ? chalk.green('coding') : '',
        m.name === suggested.reasoning ? chalk.blue('reasoning') : '',
      ]
        .filter(Boolean)
        .join(' ');
      const size = m.size ? `${(m.size / 1e9).toFixed(1)} GB` : '';
      console.log(`  ${m.name.padEnd(34)} ${size.padEnd(9)} ${tags}`);
    }
  });

program
  .command('status')
  .description('Show workspace, Ollama and Git status')
  .action(async () => {
    const project = await detectProject(workspaceRoot);
    const client = new OllamaClient();
    const running = await client.isRunning();
    console.log(chalk.bold.magenta('DAISY AI status\n'));
    console.log(`Workspace: ${project.root}`);
    console.log(`Project:   ${project.name} (${project.kind})`);
    console.log(`Ollama:    ${running ? chalk.green(`running at ${client.host}`) : chalk.red(`not reachable at ${client.host}`)}`);
    if (running) {
      const models = await client.listModels();
      console.log(`Models:    ${models.success ? models.data!.map((m) => m.name).join(', ') : models.error}`);
    }
    console.log(`Git:       ${project.git}`);
  });

program
  .command('diff')
  .description('Show the current Git diff')
  .action(async () => {
    const status = await gitStatus(workspaceRoot);
    if (status.success && !status.data?.isRepo) {
      console.log(chalk.yellow('This workspace is not a Git repository.'));
      return;
    }
    if (status.success && status.data) console.log(chalk.dim(describeStatus(status.data) + '\n'));
    const diff = await gitDiff(workspaceRoot);
    console.log(diff.success ? colourDiff(diff.data!) : chalk.red(diff.error!));
  });

async function main(): Promise<void> {
  if (process.argv.length <= 2) {
    await interactive();
    return;
  }
  await program.parseAsync(process.argv);
}

main().catch((err) => {
  if (err && (err as { name?: string }).name === 'ExitPromptError') process.exit(0);
  console.error(chalk.red(`DAISY failed: ${(err as Error).message}`));
  process.exit(1);
});
