import config from '../vite.config.ts';

// Build the fixture separately so browser validation uses bundled modules.
// The normal production build continues to contain only the application.
export default {
  ...config,
  build: {
    ...config.build,
    target: 'es2022',
    outDir: process.env.OPENCLIP_DELIVERY_BUILD || '/tmp/openclip-delivery-build',
    rolldownOptions: { input: 'tests/delivery.html' }
  }
};
