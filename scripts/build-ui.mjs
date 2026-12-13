import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC_DIR = path.join(REPO_ROOT, 'ui', 'src');
const OUT_FILE = path.join(REPO_ROOT, 'ui', 'dashboard.html');
export const MAX_DASHBOARD_BYTES = 120 * 1024;

async function main() {
  const entryJs = path.join(SRC_DIR, 'app.js');
  const templatePath = path.join(SRC_DIR, 'template.html');
  const stylesPath = path.join(SRC_DIR, 'styles.css');

  const bundled = await esbuild.build({
    entryPoints: [entryJs],
    bundle: true,
    write: false,
    format: 'iife',
    platform: 'browser',
    target: 'es2022',
    minify: true,
  });

  const jsCode = bundled.outputFiles?.[0]?.text || '';
  if (!jsCode.trim()) {
    throw new Error('esbuild 打包结果为空');
  }

  const template = fs.readFileSync(templatePath, 'utf8');
  const cssCode = fs.readFileSync(stylesPath, 'utf8');
  // 转义 </script> 防止破坏内联 script 标签
  const safeJs = jsCode.replace(/<\/script/gi, '<\\/script');

  const html = template
    .replace('/*__CSS__*/', () => cssCode)
    .replace('/*__JS__*/', () => safeJs);

  const byteLen = Buffer.byteLength(html, 'utf8');
  if (byteLen === 0 || byteLen > MAX_DASHBOARD_BYTES) {
    throw new Error(`dashboard.html 体积异常：${byteLen} bytes（上限 ${MAX_DASHBOARD_BYTES} bytes）`);
  }

  fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
  fs.writeFileSync(OUT_FILE, html, 'utf8');
  console.log(`已打包自包含 MCP App 面板: ${OUT_FILE} (${(byteLen / 1024).toFixed(1)} KB)`);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((err) => {
    console.error('[agy-memory:build-ui]', err);
    process.exit(1);
  });
}
