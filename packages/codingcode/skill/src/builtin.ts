import { join } from 'path';
import { getGlobalDir } from '@codingcode/util';
import type { Skill } from './types.js';

export const BUILTIN_AUTOMATION_SKILL_PATH = 'builtin:automation';

export function getBuiltinSkills(): Skill[] {
  return [
    {
      name: 'automation',
      description:
        'Create, inspect, update, or remove scheduled background cron automations stored in automations.yaml.',
      skillPath: BUILTIN_AUTOMATION_SKILL_PATH,
      source: 'global',
    },
  ];
}

export function renderBuiltinSkillContent(skillPath: string): string | null {
  if (skillPath !== BUILTIN_AUTOMATION_SKILL_PATH) return null;
  const automationsPath = join(getGlobalDir(), 'automations.yaml').replaceAll('\\', '/');
  return [
    '---',
    'name: automation',
    'description: "Manage scheduled cron automations via automations.yaml"',
    '---',
    '# Scheduled Automations (`automations.yaml`)',
    '',
    'Coding Code hot-reloads scheduled background automations from:',
    `\`${automationsPath}\``,
    '',
    '## Workflow',
    `1. Call \`read_file\` on \`${automationsPath}\` first (if the file does not exist yet, prepare a new file via \`*** Add File:\`). Because this file is outside the project workspace, the user will be prompted once to approve path access.`,
    '2. Modify or create the file with `apply_patch`. `SchedulerService` watches this file and reconciles live `CronJob` schedules automatically within 150ms — no restart or extra tool is needed.',
    '',
    '## YAML Schema',
    '```yaml',
    'automations:',
    '  - id: "a1b2c3d4"            # unique 8-char string ID',
    '    name: "Daily test check"  # human-readable title',
    '    description: "Run pnpm test and summarize any failures" # prompt sent to AgentService',
    '    cron: "0 9 * * 1-5"       # standard 5- or 6-field cron expression',
    '    timezone: "Asia/Shanghai" # IANA timezone',
    '    sandbox: "workspace-write" # "read-only" | "workspace-write"',
    '    enabled: true',
    '    projectCwd: "/abs/path/to/workspace"',
    '    runOnce: false            # true removes entry after first scheduled execution',
    '    createdAt: 1730000000000  # epoch ms',
    '    updatedAt: 1730000000000  # epoch ms',
    '    lastRunAt: null           # managed by scheduler (preserve existing value on edits)',
    '    lastSessionId: null       # managed by scheduler (preserve existing value on edits)',
    '```',
  ].join('\n');
}
