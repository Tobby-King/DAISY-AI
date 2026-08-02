#!/usr/bin/env node
import { Command } from 'commander';
import inquirer from 'inquirer';
import chalk from 'chalk';
import * as path from 'path';
import { Agent, describeSummary } from '../core/agent';
import { buildIndex, clearIndex, indexAge, suggestEmbeddingModel } from '../core/codeIndex';
import { detectProject } from '../core/context';
import { checkpointWarning, describeStatus, gitDiff, gitStatus } from '../core/git';
import { describeChange, readJournal, undoLast } from '../core/history';
import { isWeakAtTools, OllamaClient, resolveHost, suggestModels } from '../core/ollama';
import { isSafeCommand } from '../core/permissions';
import { clearSession } from '../core/session';
import { formatDuration } from '../core/steps';
import { previewEdit } from '../core/tools';
import {
  AgentEvents,
  ApprovalDecision,
  Approvals,
  DaisyConfig,
  DEFAULT_CONFIG,
  EditRequest,
  Mode,
  RunSummary,
  StepEvent,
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
    useCodeIndex: process.env.DAISY_NO_INDEX ? false : true,
    embeddingModel: process.env.DAISY_EMBEDDING_MODEL ?? '',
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

/** Yes / no / always, so a long build run need not be babysat. */
async function askApproval(message: string, alwaysLabel: string): Promise<ApprovalDecision> {
  const { choice } = await inquirer.prompt<{ choice: ApprovalDecision }>([
    {
      type: 'list',
      name: 'choice',
      message,
      default: 'deny',
      choices: [
        { name: 'No, skip this', value: 'deny' },
        { name: 'Yes, once', value: 'once' },
        { name: alwaysLabel, value: 'always' },
      ],
    },
  ]);
  return choice;
}

const cliApprovals: Approvals = {
  async approveEdit(req: EditRequest) {
    const [header, ...rest] = previewEdit(req).split('\n\n');
    console.log('\n' + chalk.bold(header));
    console.log(colourDiff(rest.join('\n\n')));
    return askApproval(`Apply this ${req.action}?`, 'Yes, and every change for the rest of this session');
  },
  async approveCommand(command: string, reason: string) {
    console.log('\n' + chalk.bold(`Command: ${command}`));
    console.log(chalk.dim(`Reason: ${reason}${isSafeCommand(command) ? ' (recognised validation command)' : ''}`));
    return askApproval('Run this command?', 'Yes, and every command for the rest of this session');
  },
};

/* --------------------------------------------------------------- output */

const STATUS_MARK: Record<string, string> = {
  running: '▸',
  done: '✓',
  failed: '✗',
  skipped: '–',
};

/**
 * Renders the run as a numbered activity list: the title as each step starts,
 * the outcome and duration as it finishes.
 */
function renderStep(step: StepEvent): void {
  // The closing "Completed" block already reports the summary.
  if (step.kind === 'summary') return;
  if (step.status === 'running') {
    const detail = step.detail ? chalk.dim(` — ${step.detail}`) : '';
    console.log(`\n${chalk.cyan(`${STATUS_MARK.running} ${step.id}.`)} ${chalk.bold(step.title)}${detail}`);
    return;
  }

  const mark = step.status === 'failed' ? chalk.red(STATUS_MARK.failed) : chalk.green(STATUS_MARK[step.status] ?? '✓');
  const body = step.result ? ` ${step.status === 'failed' ? chalk.red(step.result) : chalk.dim(step.result)}` : '';
  const took = step.ms !== undefined && step.ms > 400 ? chalk.dim(` · ${formatDuration(step.ms)}`) : '';
  console.log(`  ${mark}${body}${took}`);
}

function makeEvents(): AgentEvents {
  let streaming = false;
  return {
    onToken(token) {
      if (!streaming) {
        process.stdout.write(chalk.magenta('\nDaisy: '));
        streaming = true;
      }
      process.stdout.write(token);
    },
    onNotice(text) {
      // Step lines already report tool progress; notices are the exceptions.
      if (/^Read \d+ relevant file/.test(text)) return;
      console.log(chalk.yellow(`\n! ${text}`));
      streaming = false;
    },
    onStep(step) {
      // A streamed answer ends without a newline; without one the step's own
      // outcome would be printed onto the end of the model's last sentence.
      if (streaming) process.stdout.write('\n');
      streaming = false;
      renderStep(step);
    },
  };
}

async function reportCompletion(agent: Agent, summary: RunSummary): Promise<void> {
  console.log('\n' + chalk.bold.green('Completed') + chalk.dim(` · ${describeSummary(summary)} · ${formatDuration(summary.ms)}`));

  if (summary.changedFiles.length) {
    console.log('\nChanged files:');
    for (const file of summary.changedFiles) console.log(`- ${path.relative(workspaceRoot, file)}`);
    agent.invalidateProject();
  }

  if (summary.commands.length) {
    console.log('\nChecks:');
    for (const check of summary.commands) {
      console.log(`- ${check.command}: ${check.passed ? chalk.green('passed') : chalk.red('failed')}`);
    }
  }

  if (summary.changedFiles.length) {
    const status = await gitStatus(workspaceRoot);
    if (status.success && status.data?.isRepo) {
      console.log(chalk.dim('\nReview the Git diff before committing (daisy diff). Undo with "daisy undo".'));
    }
  }
}

async function warnIfDirty(): Promise<void> {
  const warning = await checkpointWarning(workspaceRoot);
  if (warning) console.log(chalk.yellow(`! ${warning}`));
}

/* --------------------------------------------------------- shared setup */

async function buildAgent(mode: Mode, modelOverride?: string, persistSession = true): Promise<Agent | null> {
  const config = loadConfig();
  const agent = new Agent({ workspaceRoot, config, approvals: cliApprovals, mode, persistSession });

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
    codingModel: modelOverride || config.codingModel || suggested.coding,
    reasoningModel: modelOverride || config.reasoningModel || suggested.reasoning,
  });
  return agent;
}

interface RunFlags {
  model?: string;
  mode?: string;
}

function resolveMode(fallback: Mode, flag?: string): Mode {
  if (flag === 'plan' || flag === 'build') return flag;
  return fallback;
}

async function runOnce(defaultMode: Mode, prompt: string, flags: RunFlags = {}): Promise<void> {
  const mode = resolveMode(defaultMode, flags.mode);
  // A one-shot command is self-contained: it neither inherits nor overwrites
  // the conversation an interactive session is keeping.
  const agent = await buildAgent(mode, flags.model, false);
  if (!agent) {
    process.exitCode = 1;
    return;
  }
  if (mode === 'build') await warnIfDirty();

  try {
    const result = await agent.run(prompt, { mode, model: flags.model }, makeEvents());
    if (result.text) console.log('\n');
    await reportCompletion(agent, result.summary);
  } catch (err) {
    console.error(chalk.red(`\n${(err as Error).message}`));
    process.exitCode = 1;
  }
}

/* ---------------------------------------------------------- interactive */

async function header(agent: Agent, mode: Mode): Promise<void> {
  const project = await detectProject(workspaceRoot);
  const model = await agent.resolveModel(mode).catch(() => 'unavailable');
  const index = await indexAge(workspaceRoot);
  const restored = await agent.restoreSession();
  console.log(chalk.bold.magenta('\nDAISY AI'));
  console.log(chalk.dim('Local coding assistant powered by Ollama\n'));
  console.log(`Workspace:  ${workspaceRoot}`);
  console.log(`Mode:       ${mode === 'plan' ? 'Plan' : 'Build'}`);
  console.log(`Model:      ${model}`);
  console.log(`Git status: ${project.git}`);
  console.log(
    `Index:      ${index ? `${index.files} file(s)${index.semantic ? ', semantic' : ''}` : 'not built (run /index)'}`,
  );
  if (restored) console.log(chalk.dim(`Restored ${restored} message(s) from your last session. /clear forgets them.`));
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

async function runIndex(embeddingModel?: string): Promise<void> {
  const config = loadConfig();
  const model = embeddingModel ?? config.embeddingModel;
  console.log(chalk.bold('\nBuilding the code index…'));
  let lastPhase = '';
  const result = await buildIndex(workspaceRoot, {
    host: config.ollamaHost,
    embeddingModel: model || undefined,
    onProgress: (progress) => {
      if (progress.phase !== lastPhase) {
        lastPhase = progress.phase;
        console.log(chalk.dim(`  ${progress.phase}…`));
      }
      if (progress.done % 200 === 0 || progress.done === progress.total) {
        console.log(chalk.dim(`  ${progress.phase} ${progress.done}/${progress.total}`));
      }
    },
  });
  if (!result.success) {
    console.error(chalk.red(result.error!));
    process.exitCode = 1;
    return;
  }
  const vectors = result.data!.files.filter((f) => f.vector?.length).length;
  console.log(
    chalk.green(
      `Indexed ${result.data!.files.length} file(s)` + (vectors ? `, ${vectors} with embeddings from ${model}.` : '.'),
    ),
  );
  if (!model) {
    console.log(
      chalk.dim(
        'For semantic search, pull an embedding model and re-run:\n' +
          '  ollama pull nomic-embed-text && daisy index --embed nomic-embed-text',
      ),
    );
  }
}

async function runUndo(count: number): Promise<void> {
  const journal = await readJournal(workspaceRoot);
  if (journal.length === 0) {
    console.log(chalk.yellow('DAISY has not changed anything in this workspace yet.'));
    return;
  }
  const next = journal.slice(-count).reverse();
  console.log(chalk.bold('\nAbout to undo:'));
  for (const record of next) console.log(`- ${describeChange(record)} (${record.reason})`);

  const { yes } = await inquirer.prompt<{ yes: boolean }>([
    { type: 'confirm', name: 'yes', message: `Undo ${next.length} change(s)?`, default: false },
  ]);
  if (!yes) return;

  const result = await undoLast(workspaceRoot, count);
  if (!result.success) {
    console.error(chalk.red(result.error!));
    process.exitCode = 1;
    return;
  }
  for (const line of result.data!) console.log(chalk.green(`✓ ${line}`));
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
              '/status            project, index and Git status',
              '/diff              show the Git diff',
              '/index [model]     build the code index, optionally with an embedding model',
              '/undo [n]          undo DAISY\'s last n changes (default 1)',
              '/clear             clear conversation history, here and on disk',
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
          const index = await indexAge(workspaceRoot);
          console.log(
            `Workspace: ${workspaceRoot}\nType: ${project.kind}\nGit: ${project.git}\n` +
              `Index: ${index ? `${index.files} file(s)${index.semantic ? ', semantic' : ''}` : 'not built'}`,
          );
          break;
        }
        case 'diff': {
          const diff = await gitDiff(workspaceRoot);
          console.log(diff.success ? colourDiff(diff.data!) : chalk.red(diff.error!));
          break;
        }
        case 'index':
          await runIndex(rest[0]);
          agent.invalidateProject();
          break;
        case 'undo':
          await runUndo(Math.max(1, Number(rest[0]) || 1));
          agent.invalidateProject();
          break;
        case 'clear':
          agent.clearHistory();
          await clearSession(workspaceRoot);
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
      await reportCompletion(agent, result.summary);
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
  .option('-m, --model <name>', 'Ollama model to use for this run')
  .action((prompt: string, flags: RunFlags) => runOnce('plan', prompt, flags));

program
  .command('plan <prompt>')
  .description('Create an implementation plan without changing files')
  .option('-m, --model <name>', 'Ollama model to use for this run')
  .action((prompt: string, flags: RunFlags) => runOnce('plan', prompt, flags));

program
  .command('run <prompt>')
  .description('Make changes (every edit, command and commit requires approval)')
  .option('-m, --model <name>', 'Ollama model to use for this run')
  .option('--mode <mode>', 'plan or build (default: build)')
  .action((prompt: string, flags: RunFlags) => runOnce('build', prompt, flags));

program
  .command('undo')
  .argument('[count]', 'how many changes to undo', '1')
  .description("Undo DAISY's most recent file changes")
  .action(async (count: string) => {
    await runUndo(Math.max(1, Number(count) || 1));
  });

program
  .command('index')
  .description('Build the code index used for retrieval and find_symbol')
  .option('--embed <model>', 'embedding model for semantic search, e.g. nomic-embed-text')
  .option('--auto-embed', 'use an installed embedding model if there is one')
  .option('--clear', 'delete the index instead of building it')
  .action(async (flags: { embed?: string; autoEmbed?: boolean; clear?: boolean }) => {
    if (flags.clear) {
      await clearIndex(workspaceRoot);
      console.log(chalk.green('Index deleted.'));
      return;
    }
    let model = flags.embed;
    if (!model && flags.autoEmbed) {
      const client = new OllamaClient(loadConfig().ollamaHost);
      const models = await client.listModels();
      model = models.success ? suggestEmbeddingModel(models.data!.map((m) => m.name)) : '';
      if (model) console.log(chalk.dim(`Using embedding model ${model}.`));
    }
    await runIndex(model);
  });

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
    const embedding = suggestEmbeddingModel(models.data!.map((m) => m.name));
    console.log(chalk.bold(`Models installed on ${client.host}:\n`));
    for (const m of models.data!) {
      const tags = [
        m.name === suggested.coding ? chalk.green('coding') : '',
        m.name === suggested.reasoning ? chalk.blue('reasoning') : '',
        m.name === embedding ? chalk.magenta('embedding') : '',
      ]
        .filter(Boolean)
        .join(' ');
      const size = m.size ? `${(m.size / 1e9).toFixed(1)} GB` : '';
      console.log(`  ${m.name.padEnd(34)} ${size.padEnd(9)} ${tags}`);
    }
  });

program
  .command('status')
  .description('Show workspace, Ollama, index and Git status')
  .action(async () => {
    const project = await detectProject(workspaceRoot);
    const client = new OllamaClient();
    const running = await client.isRunning();
    const index = await indexAge(workspaceRoot);
    const journal = await readJournal(workspaceRoot);
    console.log(chalk.bold.magenta('DAISY AI status\n'));
    console.log(`Workspace: ${project.root}`);
    console.log(`Project:   ${project.name} (${project.kind})`);
    console.log(`Ollama:    ${running ? chalk.green(`running at ${client.host}`) : chalk.red(`not reachable at ${client.host}`)}`);
    if (running) {
      const models = await client.listModels();
      console.log(`Models:    ${models.success ? models.data!.map((m) => m.name).join(', ') : models.error}`);
    }
    console.log(`Git:       ${project.git}`);
    console.log(`Index:     ${index ? `${index.files} file(s)${index.semantic ? ', semantic' : ''}` : 'not built (daisy index)'}`);
    console.log(`Undo:      ${journal.length ? `${journal.length} change(s) recorded` : 'nothing to undo'}`);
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
