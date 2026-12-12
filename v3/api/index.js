import { Hono } from 'hono';
import { handle } from 'hono/vercel';

export const config = { runtime: 'nodejs' };

const app = new Hono().basePath('/api');

app.get('/health', (c) => c.json({
  ok: true,
  app: 'masrofati-v3',
  supabaseConfigured: Boolean(process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY),
  botConfigured: Boolean(process.env.BOT_TOKEN)
}));

export default handle(app);
