require('dotenv').config();
const { z } = require('zod');

const envSchema = z.object({
  PORT:               z.string().default('3000'),
  NODE_ENV:           z.enum(['development', 'production', 'test']).default('development'),
  INSTANCE_ID:        z.string().default('local'),
  EMBED_WORKERS:      z.string().default('false'),

  DATABASE_URL:       z.string().url(),
  REDIS_URL:          z.string().url(),

  HOLD_TTL_SECONDS:   z.string().default('600').transform(Number),
  SYNC_BATCH_SIZE:    z.string().default('50').transform(Number),
  SYNC_INTERVAL_MS:   z.string().default('500').transform(Number),

  ADMIN_TOKEN:        z.string().min(1).optional(),
  JWT_SECRET:         z.string().min(1).optional(),
  JWT_ISSUER:         z.string().min(1).optional(),
  JWT_AUDIENCE:       z.string().min(1).optional(),
  SECURITY_CODE:      z.string().min(1).optional(),

  DEMO_MODE:          z.string().default('false'),
  CORS_ORIGIN:        z.string().default('').transform(s => s.replace(/\/+$/, '')),
  MAX_JSON_BODY:      z.string().default('100kb'),
  DB_SSL_REJECT_UNAUTHORIZED:    z.enum(['true', 'false']).optional(),
  REDIS_SSL_REJECT_UNAUTHORIZED: z.enum(['true', 'false']).optional(),
}).superRefine((data, ctx) => {
  if (data.DEMO_MODE === 'true' && !data.JWT_SECRET) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['JWT_SECRET'],
      message: 'JWT_SECRET is required when DEMO_MODE=true',
    });
  }
  if (data.NODE_ENV === 'production') {
    if (!data.ADMIN_TOKEN) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['ADMIN_TOKEN'],
        message: 'ADMIN_TOKEN is required when NODE_ENV=production',
      });
    }
    if (!data.JWT_SECRET) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['JWT_SECRET'],
        message: 'JWT_SECRET is required when NODE_ENV=production',
      });
    }
  }
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  console.error('❌  Missing or invalid environment variables:');
  console.error(parsed.error.flatten().fieldErrors);
  process.exit(1);
}

module.exports = parsed.data;

