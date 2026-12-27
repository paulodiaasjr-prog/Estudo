const { test, expect } = require('@playwright/test');

const baseUrl = process.env.ESTUDO_E2E_URL || '';
const email = process.env.ESTUDO_E2E_EMAIL || '';
const password = process.env.ESTUDO_E2E_PASSWORD || '';
const writesAllowed = process.env.ESTUDO_E2E_ALLOW_WRITES === 'true';

test.skip(
  !baseUrl || !email || !password || !writesAllowed,
  'E2E de sincronização desabilitado: configure URL de preview, credenciais da conta exclusiva de QA e ESTUDO_E2E_ALLOW_WRITES=true.'
);

function assertSafePreviewUrl() {
  const url = new URL(baseUrl);
  if (url.protocol !== 'https:' || !url.hostname.endsWith('.workers.dev')) {
    throw new Error('Os testes E2E de escrita aceitam somente uma URL HTTPS do tipo Cloudflare workers.dev.');
  }
  if (url.hostname === 'estudo.paulo-diaas-jr.workers.dev' || url.hostname.startsWith('estudo.')) {
    throw new Error('A URL informada parece ser produção. Use uma URL de preview com identificador de deployment.');
  }
  return url;
}

async function signIn(page) {
  await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
  await expect(page.locator('#authForm')).toBeVisible({ timeout: 30000 });
  await page.locator('#authEmail').fill(email);
  await page.locator('#authPassword').fill(password);
  await page.locator('#authSubmit').click();

  await expect(page.locator('.app-shell')).toBeVisible({ timeout: 45000 });
  await expect(page.locator('#syncStatus')).toContainText(/sincronizado/i, { timeout: 45000 });
}

async function openSrsPanel(page) {
  await page.locator('[data-view="errors"]').click();
  await expect(page.locator('#srsPreset')).toBeVisible();
}

async function waitUntilCacheIsPending(page, expectedPreset) {
  await page.waitForFunction((preset) => {
    const prefix = 'estudo_student_cache_v1:';
    const key = Object.keys(localStorage).find((item) => item.startsWith(prefix));
    if (!key) return false;
    try {
      const cache = JSON.parse(localStorage.getItem(key) || 'null');
      return Boolean(
        cache &&
        cache.pending === true &&
        cache.data &&
        cache.data.srsConfig &&
        cache.data.srsConfig.preset === preset
      );
    } catch (_) {
      return false;
    }
  }, expectedPreset, { timeout: 15000 });
}

async function runConflictChoice(browser, choice) {
  const contextA = await browser.newContext();
  const contextB = await browser.newContext();
  const pageA = await contextA.newPage();
  const pageB = await contextB.newPage();
  let originalPreset = null;

  try {
    await Promise.all([signIn(pageA), signIn(pageB)]);
    await Promise.all([openSrsPanel(pageA), openSrsPanel(pageB)]);

    originalPreset = await pageB.locator('#srsPreset').inputValue();
    const available = ['default', 'intensive', 'longterm'].filter((preset) => preset !== originalPreset);
    if (available.length !== 2) throw new Error('Não foi possível selecionar dois presets alternativos para o cenário.');

    const localPreset = available[0];
    const cloudPreset = available[1];

    // O contexto A fica realmente offline no nível do Chromium.
    await contextA.setOffline(true);
    await expect.poll(() => pageA.evaluate(() => navigator.onLine)).toBe(false);
    await pageA.locator('#srsPreset').selectOption(localPreset);
    await waitUntilCacheIsPending(pageA, localPreset);

    // O contexto B grava uma preferência conflitante enquanto A permanece offline.
    await pageB.locator('#srsPreset').selectOption(cloudPreset);
    await expect(pageB.locator('#syncStatus')).toContainText(/sincronizado/i, { timeout: 30000 });
    await expect(pageB.locator('#srsPreset')).toHaveValue(cloudPreset);

    // A reconexão real provoca a detecção da revisão remota concorrente.
    await contextA.setOffline(false);
    await expect.poll(() => pageA.evaluate(() => navigator.onLine)).toBe(true);
    await expect(pageA.locator('#syncConflictModal')).toBeVisible({ timeout: 45000 });
    await expect(pageA.locator('#btnKeepLocalVersion')).toBeEnabled();
    await expect(pageA.locator('#btnUseCloudVersion')).toBeEnabled();

    if (choice === 'device') {
      await pageA.locator('#btnKeepLocalVersion').click();
      await expect(pageA.locator('#srsPreset')).toHaveValue(localPreset, { timeout: 30000 });
    } else {
      await pageA.locator('#btnUseCloudVersion').click();
      await expect(pageA.locator('#srsPreset')).toHaveValue(cloudPreset, { timeout: 30000 });
    }

    await expect(pageA.locator('#syncConflictModal')).toBeHidden({ timeout: 30000 });
    await expect(pageA.locator('#syncStatus')).toContainText(/sincronizado/i, { timeout: 30000 });

    // A segunda sessão recarrega e confirma o estado remoto resolvido.
    await pageB.reload({ waitUntil: 'domcontentloaded' });
    await expect(pageB.locator('.app-shell')).toBeVisible({ timeout: 45000 });
    await expect(pageB.locator('#syncStatus')).toContainText(/sincronizado/i, { timeout: 45000 });
    await openSrsPanel(pageB);
    const expectedPreset = choice === 'device' ? localPreset : cloudPreset;
    await expect(pageB.locator('#srsPreset')).toHaveValue(expectedPreset, { timeout: 30000 });
  } finally {
    // Restaura o preset inicial no estado remoto ao final do cenário.
    // Se o teste falhar com modal pendente, escolhe a versão da nuvem para não
    // deixar o cache de A concorrer novamente durante o cleanup.
    await contextA.setOffline(false).catch(() => {});
    if (originalPreset && !pageB.isClosed()) {
      try {
        if (await pageA.locator('#syncConflictModal').isVisible().catch(() => false)) {
          const cloudChoice = pageA.locator('#btnUseCloudVersion');
          if (await cloudChoice.isEnabled().catch(() => false)) await cloudChoice.click();
        }
        await pageB.reload({ waitUntil: 'domcontentloaded' });
        await expect(pageB.locator('.app-shell')).toBeVisible({ timeout: 30000 });
        await expect(pageB.locator('#syncStatus')).toContainText(/sincronizado/i, { timeout: 30000 });
        await openSrsPanel(pageB);
        await pageB.locator('#srsPreset').selectOption(originalPreset);
        await expect(pageB.locator('#syncStatus')).toContainText(/sincronizado/i, { timeout: 30000 });
      } catch (cleanupError) {
        console.error('Falha ao restaurar o preset inicial do perfil E2E:', cleanupError.message);
      }
    }
    await Promise.all([contextA.close(), contextB.close()]);
  }
}

test.describe('Sincronização entre dois dispositivos', () => {
  test.describe.configure({ mode: 'serial' });

  test.beforeAll(() => {
    assertSafePreviewUrl();
  });

  test('a escolha Manter esta versão prevalece após conflito real offline/online', async ({ browser }) => {
    await runConflictChoice(browser, 'device');
  });

  test('a escolha Manter versão da nuvem prevalece após conflito real offline/online', async ({ browser }) => {
    await runConflictChoice(browser, 'cloud');
  });
});
