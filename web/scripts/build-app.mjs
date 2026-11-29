import { createRequire } from 'node:module';
import { readFile, writeFile, mkdir, copyFile, cp, readdir } from 'node:fs/promises';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const esbuild = createRequire(join(root, 'web/sandbox/upstream/package.json'))('esbuild');
const out = join(root, 'public');
const dist = join(root, 'web/dist');
const runtimeCacheVersion = '3';
await mkdir(out, { recursive: true });
await esbuild.build({
  entryPoints: [join(root, 'web/entry.js')], outfile: join(out, 'main.js'),
  bundle: true, minify: true, format: 'esm', platform: 'browser', target: ['chrome120'],
  legalComments: 'external', logLevel: 'info',
  plugins: [{ name: 'pthread-versioned-url', setup(build) {
    build.onLoad({ filter: /melonds\.js$/ }, async args => {
      const source = await readFile(args.path, 'utf8');
      const oldURL = 'new URL("melonds.js", import.meta.url)';
      if (source.split(oldURL).length !== 2) {
        throw Error('Unexpected Emscripten pthread worker URL: update the build patch');
      }
      // main.js is imported with ?v=<buildId>. Use the same query for the
      // pthread module so an old cached melonds.js never receives CMD_LOAD=1.
      const newURL = 'new URL("melonds.js" + new URL(import.meta.url).search, import.meta.url)';
      return { contents: source.replace(oldURL, newURL), loader: 'js' };
    });
  } }, { name: 'pthread-source', setup(build) {
    build.onResolve({ filter: /melonds\.worker\.js$/ }, () => ({ path: 'pthread-bootstrap', namespace: 'pthread-source' }));
    build.onLoad({ filter: /.*/, namespace: 'pthread-source' }, async () => {
      // Older Emscripten emits a separate worker. Newer versions embed the
      // pthread bootstrap in melonds.js and do not emit this file at all.
      let contents = '';
      try { contents = await readFile(join(root, 'web/dist/melonds.worker.js'), 'utf8'); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      return { contents, loader: 'text' };
    });
  } }]
});
const html = await readFile(join(root, 'web/index.html'), 'utf8');
const css = await readFile(join(root, 'web/style.css'), 'utf8') + '\n' + await readFile(join(root, 'web/debugger.css'), 'utf8');
const loader = await readFile(join(root, 'web/loader.js'), 'utf8');
// Bump runtimeCacheVersion to invalidate all published runtime asset URLs.
const buildHash = createHash('sha256').update(runtimeCacheVersion).update('\0')
  .update(await readFile(join(out, 'main.js')))
  .update(await readFile(join(dist, 'melonds.js')))
  .update(await readFile(join(dist, 'melonds.wasm')))
  .update(loader).update(html).update(css).digest('hex').slice(0, 20);
const buildId = BigInt('0x' + buildHash).toString(10);
await writeFile(join(out, 'index.html'), html.replace('<link rel="stylesheet" href="./style.css">', `<style>${css}</style>`)
  .replace('src="./loader.js"', `src="./loader.js?v=${buildId}"`));
await writeFile(join(out, 'loader.js'), loader.replaceAll('__MELONDS_BUILD_ID__', buildId));
for (const name of await readdir(dist)) {
  if (name === '.gitkeep') continue;
  await cp(join(dist, name), join(out, name), { recursive: true, force: true });
}
await copyFile(join(root, 'LICENSE'), join(out, 'LICENSE'));
await copyFile(join(root, 'API.md'), join(out, 'API.md'));
await mkdir(join(out, 'examples'), { recursive: true });
await copyFile(join(root, 'web/examples/rakuraku-wireless-start.js'), join(out, 'examples/rakuraku-wireless-start.js'));
try { await cp(join(root, 'web/dq9/certs'), join(out, 'dq9/certs'), { recursive: true }); }
catch (error) { if (error.code !== 'ENOENT') throw error; }
console.log('public: index.html, loader.js, main.js, web/dist contents');
