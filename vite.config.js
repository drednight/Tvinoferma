import { defineConfig } from 'vite';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
const version = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version;
let revision = 'unknown';
try {
  revision = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
} catch {
  /* source archive */
}

export default defineConfig({
  clearScreen: false,
  define: { __TF_BUILD_INFO__: JSON.stringify({ version, revision }) },
  server: {
    port: 1420,
    strictPort: true,
    allowedHosts: ['.e2b.app'],
    // ВАЖНОЕ ИЗМЕНЕНИЕ НИЖЕ:
    watch: {
      // Игнорируем папку src-tauri/target, чтобы OneDrive/Vite не конфликтовали с Cargo
      ignored: ['**/src-tauri/target/**']
    }
  },
  build: {
    outDir: 'dist',
    rollupOptions: {
      input: {
        main: 'index.html',
        overlay: 'game-overlay.html',
        guide: 'game-guide.html'
      }
    },
    target: 'es2021'
  },
  test: {
    environment: 'jsdom',
    include: ['tests/**/*.test.js'],
    // Облачная синхронизация Google/Яндекс отключена в приложении; её наборы
    // оставлены в репозитории для будущего включения и не входят в проверки релиза.
    exclude: ['tests/cloud*.test.js', 'tests/coinCheckPolicy.test.js'],
    // Тяжёлые криптографические наборы (scrypt + AES-GCM) при пяти параллельных
    // процессах перегружают threadpool даже на 6 ядрах: отдельные тесты выходят за
    // 30 секунд и выглядят как падение. CI уже запускает шарды с двумя рабочими,
    // повторяем это локально; при необходимости число можно поднять через TF_TEST_WORKERS.
    maxWorkers: Number(process.env.TF_TEST_WORKERS) || 2,
    // На медленной машине (OneDrive, антивирус, параллельная сборка) тесты страниц сайта выполняются дольше 5 с по умолчанию.
    // Отдельные облачные сценарии намеренно выполняют настоящий scrypt и под нагрузкой
    // выходят за 30 с; это не зависание, поэтому общий запас увеличен.
    testTimeout: 120000,
    hookTimeout: 120000
  }
});
