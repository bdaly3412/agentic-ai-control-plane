import { configDefaults, defineConfig } from 'vitest/config';

// The sandbox suite needs a real disposable SeaweedFS; it runs only via `npm run test:sandbox`.
export default defineConfig({ test: { exclude: [...configDefaults.exclude, 'test/sandbox/**'] } });
