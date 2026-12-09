import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'com.mogmen.pos',
  appName: 'Mogmen POS',
  webDir: 'dist',
  server: { androidScheme: 'https' },   // secure context: crypto.randomUUID, IndexedDB, Supabase auth
  android: { allowMixedContent: false }
};

export default config;
