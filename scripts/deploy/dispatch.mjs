import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export function dispatch(args, env, spawn) {
  // npm can consume flags into npm_config_* instead of forwarding them as arguments.
  for (const key of Object.keys(env)) {
    if (/^npm_config_dry_?run$/i.test(key)) throw new Error('Deploy does not support --dry-run.');
    if (/^npm_config_preview$/i.test(key)) throw new Error('Deploy does not support --preview.');
    if (/^npm_config_check$/i.test(key)) throw new Error('Deploy does not support --check.');
    if (/^npm_config_(ref|branch|repo|repository|workflow)$/i.test(key)) {
      throw new Error(`Deploy does not accept target overrides (${key}).`);
    }
    if (/^GH_REPO$/i.test(key)) throw new Error('Unset GH_REPO before deploying.');
  }
  if (args.length) throw new Error('Deploy accepts no arguments.');

  const result = spawn('gh', ['workflow', 'run', 'deploy.yml', '--ref', 'main'], { stdio: 'inherit' });
  if (result.error) throw result.error;
  return result.status ?? 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exitCode = dispatch(process.argv.slice(2), process.env, spawnSync);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
