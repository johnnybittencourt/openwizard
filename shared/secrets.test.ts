import assert from 'node:assert/strict'
import test from 'node:test'
import { pastedSecret } from './secrets.js'

const HEX = 'a1b2c3d4e5f60718293a4b5c6d7e8f90'

test('pastedSecret: a key or password about to be sent is noticed', () => {
  for (const [text, want] of [
    [`use sk-proj-${HEX} aqui`, `sk-proj-${HEX}`],
    [`ghp_${HEX}AbCd`, `ghp_${HEX}AbCd`],
    ['minha senha: Tr0vao!azul', 'Tr0vao!azul'],
    ['senha do banco: 884422', '884422'],
    ['API_KEY="k9$Lm2pQ7z"', 'k9$Lm2pQ7z'],
    [`curl -H "Authorization: Bearer ${HEX}"`, HEX],
    ['DB_PASSWORD=Tr0vaoAzul9', 'Tr0vaoAzul9'],
    ['export AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG', 'wJalrXUtnFEMI/K7MDENG'],
    ['{"user":"ana","password": "Tr0vao!azul"}', 'Tr0vao!azul'],
    ["const apiKey = 'k9Lm2pQ7zAbc'", 'k9Lm2pQ7zAbc'],
    ['a senha do wifi é Tr0vao9azul.', 'Tr0vao9azul'],
    ['my password is Tr0vao9azul', 'Tr0vao9azul'],
    [`client_secret=${HEX}`, HEX],
    ['client_secret=abc123def456ghi789', 'abc123def456ghi789'],
    [`private_key=${HEX}`, HEX],
    [`access_key: ${HEX}`, HEX],
    [`secret_key=${HEX}`, HEX],
    [`SECRET_KEY=${HEX}`, HEX],
    ['db_password: Tr0vaoAzul9', 'Tr0vaoAzul9'],
    [`https://api.exemplo.com/x?access_token=${HEX}&page=2`, HEX],
    ['aws_secret_access_key = wJalrXUtnFEMI/K7MDENG', 'wJalrXUtnFEMI/K7MDENG'],
    ['postgres://admin:s3gr3do@db.example.com/app', 's3gr3do'],
  ] as const) assert.equal(pastedSecret(text), want, text)
  assert.ok(pastedSecret('-----BEGIN RSA PRIVATE KEY-----\nMIIEabc\n-----END RSA PRIVATE KEY-----'))
})

test('pastedSecret: code, examples and ordinary text pass', () => {
  for (const text of [
    'arrume o commit 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08 e o token de login',
    'const token = getToken(user1)', 'password: process.env.DB_PASS1', "token = req.headers['x-token-2']", 'secret: ${{ secrets.KEY1 }}',
    'token: 128000', 'OPENAI_API_KEY=sk-xxxxxxxxxxxxxxxxxxxxxxxx', 'api_key: <your-key-1>', 'password: your_password_1', 'AWS: AKIAIOSFODNN7EXAMPLE',
    'postgres://postgres:postgres1@localhost:5432/app', 'Authorization: Bearer authentication-middleware', 'senha: peça ao gerente',
    'a senha nova está na página: https://intranet.exemplo.com/2026', '-----BEGIN CERTIFICATE-----\nMIIE\n-----END CERTIFICATE-----',
    'src/engine/providers/RecordingTimeline2026AbCdEfGhIjKl.tsx', 'token: string; password?: string',
    'MAX_TOKENS=128000', 'NEXT_TOKEN=${TOKEN_2024}', 'PWD=C:\\Users\\ana1', '"token": "string", "password": "password123"', 'a senha é obrigatória e o cadastro abre em 2026',
    'the password is required, see step 2','DB_PASSWORD=os.environ["DB_PASS1"]', "apiKey = getKey('a1')", 'primary_key="users_id_1"',
    'connect(db_password=password1, access_token=token2)', 'client_secret = settings.client_secret_v2', 'user_token: response.data.token1', 'auth_token=getToken2(a)',
    'access_token = user_token_2024', 'max_token=128000', `next_page_token=${HEX}`, 'csrf_token: z.string().min(16)', 'client_secret=your_client_secret_1',
    'client_secret=abc123...', 'client_secret: ${CLIENT_SECRET_2}', 'refresh_token: refreshToken2 ?? null', `commit_sha=${HEX}`, 'reset_password=/conta/nova2senha3',
    'access_key = settings.access_key_2', "SECRET_KEY = os.environ['SECRET_KEY_2']", 'secret_key: config.secretKey2',
  ]) assert.equal(pastedSecret(text), null, text)
})

test('pastedSecret: the same key is asked about once; another one still is', () => {
  const asked = new Set(['Tr0vao!azul'])
  assert.equal(pastedSecret('senha: Tr0vao!azul', asked), null)
  assert.equal(pastedSecret('senha: Tr0vao!azul e a outra senha: M4r&calmo', asked), 'M4r&calmo')
  for (const text of ['senha: Tr0vao!azul9', 'senha: Tr0vao!a']) assert.equal(pastedSecret(text, asked), null, 'closed halfway through typing it')
  const jwt = 'Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.c2lnbmF0dXJhMTIz'
  assert.equal(pastedSecret(jwt, new Set([pastedSecret(jwt)!])), null, 'one value that two patterns match')
})

test('pastedSecret: a long text never holds the box up', () => {
  for (const text of ['a.'.repeat(200_000), 'senha '.repeat(80_000), 'x'.repeat(400_000), 'Bearer '.repeat(60_000)]) {
    const t0 = performance.now()
    pastedSecret(text)
    assert.ok(performance.now() - t0 < 1500, text.slice(0, 8))
  }
})
