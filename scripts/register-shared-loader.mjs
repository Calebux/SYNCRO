/**
 * Lightweight ESM resolution hook so standalone Node `--experimental-strip-types`
 * verification scripts (which run in CI without `npm install`) can resolve
 * `@syncro/shared/<subpath>` workspace imports directly to `shared/src/*`.
 */
import { register } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

const SUBPATH_MAP = {
  '@syncro/shared': path.join(repoRoot, 'shared/src/index.ts'),
  '@syncro/shared/gateway-protocol': path.join(repoRoot, 'shared/src/types/gateway-protocol.ts'),
  '@syncro/shared/asset-units': path.join(repoRoot, 'shared/src/logic/asset-units.ts'),
};

const loaderSource = `
const SUBPATH_MAP = ${JSON.stringify(
  Object.fromEntries(
    Object.entries(SUBPATH_MAP).map(([k, v]) => [k, pathToFileURL(v).href]),
  ),
)};

export async function resolve(specifier, context, nextResolve) {
  if (Object.prototype.hasOwnProperty.call(SUBPATH_MAP, specifier)) {
    return {
      url: SUBPATH_MAP[specifier],
      shortCircuit: true,
    };
  }
  // Handle extensionless relative imports inside shared/src when loaded via strip-types
  if (
    context.parentURL &&
    context.parentURL.includes('/shared/src/') &&
    (specifier.startsWith('./') || specifier.startsWith('../')) &&
    !/\\.[a-z]+$/i.test(specifier)
  ) {
    return nextResolve(specifier + '.ts', context);
  }
  return nextResolve(specifier, context);
}
`;

register(`data:text/javascript,${encodeURIComponent(loaderSource)}`, import.meta.url);
