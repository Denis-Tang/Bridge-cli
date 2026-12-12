#!/usr/bin/env node

import { Command } from 'commander';
import { doctorCommand } from './commands/doctor.js';
import { demoCommand } from './commands/demo.js';
import { initCommand } from './commands/init.js';
import { submitCommand } from './commands/submit.js';
import { statusCommand } from './commands/status.js';
import { approveCommand } from './commands/approve.js';
import { resumeCommand } from './commands/resume.js';
import { cancelCommand } from './commands/cancel.js';
import { dbCommand } from './commands/db.js';
import { configCommand } from './commands/config.js';
import { revokeCommand } from './commands/revoke.js';
import { auditCommand } from './commands/audit.js';
import { reconcileCommand } from './commands/reconcile.js';
import { privacyCommand } from './commands/privacy.js';
import { dashboardCommand } from './commands/dashboard.js';
import { recoverCommand } from './commands/recover.js';
import { gcCommand } from './commands/gc.js';
import { budgetCommand } from './commands/budget.js';

const program = new Command();

program
  .name('bridge')
  .description('Bridge · 规划、执行和恢复本地编程任务')
  .addHelpText('before', `先试用   bridge demo   离线体验审查中断后恢复，自动清理临时项目

常用流程（在目标项目根目录运行）
  bridge init                   预览配置，确认后加 --apply 写入
  bridge plan "任务"             调用 Codex 规划，加 --dry-run 仅预览请求
  bridge status                 查看运行记录和下一步
  bridge run                    批准并执行唯一待执行计划
  bridge resume --confirm-pause <pause-id>   确认并恢复暂停阶段

真实施工规划需加 --worker real-pi --reviewer codex-cli。
真实项目执行还需 --allow-real-project。多个未结束的运行需指定运行 ID。
`)
  .version('0.1.0');

program.addCommand(demoCommand);
program.addCommand(doctorCommand);
program.addCommand(initCommand);
program.addCommand(submitCommand);
program.addCommand(statusCommand);
program.addCommand(approveCommand);
program.addCommand(resumeCommand);
program.addCommand(cancelCommand);
program.addCommand(dbCommand);
program.addCommand(configCommand);
program.addCommand(revokeCommand);
program.addCommand(auditCommand);
program.addCommand(reconcileCommand);
program.addCommand(privacyCommand);
program.addCommand(dashboardCommand);
program.addCommand(recoverCommand);
program.addCommand(gcCommand);
program.addCommand(budgetCommand);

if (process.argv.length === 2) {
  program.outputHelp();
} else {
  await program.parseAsync(process.argv).catch((error: unknown) => {
    console.error('  ✗ ' + (error instanceof Error ? error.message : String(error)));
    process.exitCode = 1;
  });
}
