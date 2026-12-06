// 测试用的假用量监控进程：和 `tokenpulse bridge` 说同样的协议（一行一个 JSON），行为由命令控制。
// FAKE_CRASH_ON_START=1 时一启动就退出（测试反复崩溃后不再重启）。
import { createInterface } from 'node:readline';

const send = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`);

if (process.env.FAKE_CRASH_ON_START === '1') {
  process.stderr.write('启动失败（假的）\n');
  process.exit(1);
}

send({ event: 'tp://status', payload: { phase: 'ready', argv: process.argv.slice(2) } });

const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const { id, cmd, args } = JSON.parse(line);
  switch (cmd) {
    case 'fail':
      send({ id, err: 'boom' });
      break;
    case 'crash':
      process.stderr.write('崩溃了（假的）\n');
      process.exit(3);
      break;
    case 'slow':
      break; // 永远不回答
    case 'emit':
      send({ event: args.name, payload: args.payload });
      send({ id, ok: null });
      break;
    default:
      send({ id, ok: { cmd, args } });
  }
});
// 标准输入关掉就收尾退出（和真的一样）
rl.on('close', () => process.exit(0));
