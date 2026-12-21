/** Canonical PI_HC_* option reader. */
export function piHcOption(name: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const raw = env[name];
  return typeof raw === 'string' && raw.trim() !== '' ? raw : undefined;
}
