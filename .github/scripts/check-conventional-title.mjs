import { fileURLToPath } from 'node:url'

export const TYPES = ['feat', 'fix', 'docs', 'style', 'refactor', 'perf', 'test', 'build', 'ci', 'chore', 'revert']

const FORMAT = new RegExp(`^(${TYPES.join('|')})(?:\\([^()\\r\\n]+\\))?!?: \\S[^\\r\\n]*$`)

export function isConventionalTitle(title) {
  return typeof title === 'string' && !/[\r\n]/.test(title) && FORMAT.test(title)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const title = process.argv[2] ?? process.env.PR_TITLE
  if (!isConventionalTitle(title)) {
    console.error('Use <type>[optional scope][!]: <description>. Example: feat(hero): add a compact layout')
    console.error(`Allowed types: ${TYPES.join(', ')}`)
    process.exitCode = 1
  }
}
