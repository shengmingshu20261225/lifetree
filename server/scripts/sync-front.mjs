// 把仓库根目录的 生命树.html 同步到 server/public/index.html
// 目的：改页面只改一个文件，部署副本自动保持一致
// 用法：node scripts/sync-front.mjs（在 server/ 下执行）
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const src = path.join(here, '..', '..', '生命树.html');
const dst = path.join(here, '..', 'public', 'index.html');

if (!fs.existsSync(src)) {
  console.error('找不到源文件：' + src);
  process.exit(1);
}
const buf = fs.readFileSync(src);
fs.mkdirSync(path.dirname(dst), { recursive: true });
fs.writeFileSync(dst, buf);
const h = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 12);
console.log('已同步 生命树.html → server/public/index.html  ' + buf.length + ' 字节  sha256:' + h);
