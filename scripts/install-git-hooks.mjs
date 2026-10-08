import { env } from 'node:process';

// Production consumers omit Husky; Git hooks belong only in developer checkouts.
if (env.NODE_ENV !== 'production') {
  const { default: husky } = await import('husky');
  husky();
}
