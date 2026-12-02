/**
 * Background service worker for the Accessibility Inspector extension
 * Handles accessibility checks and communication between popup and content scripts
 */

importScripts('utils/scenario-runner.js', 'utils/audit-results.js', 'utils/workflow-runner.js');

// Listen for messages from popup or content scripts
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (request?.action === 'checkAccessibility') {
    if (sender.id !== chrome.runtime.id || sender.url !== chrome.runtime.getURL('popup/popup.html')) {
      sendResponse({ error: 'Проверку можно запускать только из интерфейса расширения' });
      return false;
    }
    handleAccessibilityCheck(request.url, request.format, {
      scenarios: request.scenarios === true, profile: request.profile, level: request.level, workflow: request.workflow
    })
      .then(sendResponse)
      .catch(error => sendResponse({ error: error.message }));
    return true; // Indicates async response
  }
});

/**
 * Main function to handle accessibility checking process
 * @param {string} url - URL to check
 * @param {string} format - Report format (json, html, text)
 */
async function handleAccessibilityCheck(url, format, options = {}) {
  if (options.workflow) A11yWorkflowRunner.validate(options.workflow, url);
  // Check if scripting API is available
  if (!chrome.scripting) {
    throw new Error('API scripting недоступен. Проверьте разрешения в manifest.json.');
  }

  let tab;
  try {
    console.log('Создание вкладки для URL:', url);
    
    // Validate URL format
    if (!isValidHttpUrl(url)) {
      throw new Error('Недопустимый формат URL. Используйте http:// или https://');
    }

    // Create a new tab for checking
    tab = await chrome.tabs.create({ url, active: false });
    
    // Wait for the page to load completely
    await waitForTabLoad(tab.id);

    console.log('Страница загружена, внедряются сценарии...');

    const existingScripts = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => typeof runA11yChecks === 'function' &&
        typeof A11yStandardsChecks !== 'undefined' && typeof axe !== 'undefined' &&
        typeof A11yAxeLocale !== 'undefined' && typeof A11yScenarioChecks !== 'undefined' &&
        typeof A11yInteractionChecks !== 'undefined' && typeof A11yAuditResults !== 'undefined' && Boolean(window.a11yInspectorReady)
    });

    // Manifest content scripts may already be loaded in this tab.
    if (!existingScripts[0]?.result) {
      await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        files: [
          'vendor/axe.min.js',
          'vendor/axe-locale-ru.js',
          'utils/audit-results.js',
          'utils/standards-checks.js',
          'utils/scenario-checks.js',
          'utils/interaction-checks.js',
          'utils/color-utils.js',
          'utils/a11y-rules.js',
          'utils/doka-links.js',
          'utils/report-coverage.js',
          'utils/report-generator.js',
          'utils/language-detector.js',
          'content-script.js'
        ]
      });
    }

    console.log('Сценарии внедрены, ожидание инициализации...');

    // Wait for content script to be ready
    await waitForContentScript(tab.id);

    console.log('Сценарий страницы готов, выполняются проверки...');

    // Execute accessibility checks and get raw data
    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: performAccessibilityCheck,
      args: [options]
    });

    if (!results || !results[0] || !results[0].result) {
      throw new Error('Проверка доступности не вернула результатов');
    }

    const checkResult = results[0].result;
    if (checkResult.error) throw new Error(checkResult.error);
    
    // Validate the result structure
    if (typeof checkResult === 'string' && checkResult.includes('Error:')) {
      throw new Error(`Ошибка сценария страницы: ${checkResult}`);
    }

    if (!checkResult.issues || !checkResult.summary) {
      throw new Error('Проверка доступности вернула данные в недопустимом формате');
    }

    if (options.scenarios) {
      const scenarioResult = await A11yScenarioRunner.run(tab.id);
      checkResult.issues.push(...scenarioResult.issues);
      checkResult.coverage = { ...checkResult.coverage, scenarios: scenarioResult.coverage };
      checkResult.summary = {
        total: checkResult.issues.length,
        errors: checkResult.issues.filter(issue => issue.type === 'error').length,
        warnings: checkResult.issues.filter(issue => issue.type === 'warning').length
      };
    }

    if (options.workflow) {
      const workflowResult = await A11yWorkflowRunner.run(tab.id, options.workflow, url);
      checkResult.issues.push(...workflowResult.issues);
      checkResult.coverage = { ...checkResult.coverage, workflow: workflowResult.coverage };
    }
    Object.assign(checkResult, A11yAuditResults.normalize(checkResult, options));

    console.log('Проверка доступности завершена, формируется отчёт...');

    // Generate the report using ReportGenerator from content script
    const reportResults = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: generateReportInContentScript,
      args: [checkResult, format]
    });

    if (!reportResults || !reportResults[0] || !reportResults[0].result) {
      throw new Error('Не удалось сформировать отчёт');
    }

    const report = reportResults[0].result;
    
    // Element snapshots may contain HTML inside an otherwise valid report.
    if (format !== 'html' && typeof report === 'string' && /^\s*(?:<!doctype\s+html|<html(?:\s|>))/i.test(report)) {
        throw new Error('Вместо отчёта о доступности получен HTML. Возможно, URL недоступен.');
    }

    return { report, format, data: checkResult };


  } catch (error) {
    console.error('Ошибка в handleAccessibilityCheck:', error);
    throw new Error(`Не удалось проверить сайт: ${error.message}`);
  } finally {
    // Always close the checking tab
    if (tab?.id) {
      try {
        await chrome.tabs.remove(tab.id);
        console.log('Вкладка проверки закрыта');
      } catch (e) {
        console.warn('Не удалось закрыть вкладку:', e.message);
      }
    }
  }
}

/**
 * Wait for tab to load completely
 * @param {number} tabId - ID of the tab to wait for
 */
function waitForTabLoad(tabId) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = error => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      chrome.tabs.onUpdated.removeListener(listener);
      chrome.tabs.onRemoved?.removeListener(removed);
      if (error) reject(error); else resolve();
    };
    const timeout = setTimeout(() => finish(new Error('Время загрузки страницы истекло (30 секунд)')), 30000);
    const removed = removedId => { if (removedId === tabId) finish(new Error('Вкладка проверки закрыта')); };

    function listener(updatedTabId, info) {
      if (updatedTabId === tabId && info.status === 'complete') {
        finish();
      }
    }

    chrome.tabs.onUpdated.addListener(listener);
    chrome.tabs.onRemoved?.addListener(removed);

    // Check if tab is already loaded
    chrome.tabs.get(tabId, (tab) => {
      const error = chrome.runtime.lastError;
      if (error || !tab) finish(new Error(error?.message || 'Вкладка проверки недоступна'));
      else if (tab.status === 'complete') finish();
    });
  });
}

/**
 * Wait for content script to initialize
 * @param {number} tabId - ID of the tab
 */
function waitForContentScript(tabId) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let retry;
    const finish = error => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      clearTimeout(retry);
      if (error) reject(error); else resolve();
    };
    const timeout = setTimeout(() => finish(new Error('Сценарий страницы не загрузился (10 секунд)')), 10000);

    let attempts = 0;
    const maxAttempts = 50;

    const checkScript = async () => {
      if (settled) return;
      attempts++;
      try {
        const results = await chrome.scripting.executeScript({
          target: { tabId: tabId },
          func: () => {
            return {
              hasRunA11yChecks: typeof runA11yChecks === 'function',
              hasColorUtils: typeof ColorUtils !== 'undefined',
              hasA11yRules: typeof A11yRules !== 'undefined',
              hasReportGenerator: typeof ReportGenerator !== 'undefined',
              isReady: !!window.a11yInspectorReady
            };
          }
        });

        if (settled) return;
        const dependencies = results[0]?.result;
        if (dependencies?.hasRunA11yChecks &&
            dependencies.hasColorUtils && 
            dependencies.hasA11yRules &&
            dependencies.hasReportGenerator &&
            dependencies.isReady) {
          finish();
        } else {
          console.log('Ожидание зависимостей:', dependencies);
          if (attempts >= maxAttempts) {
            finish(new Error(`Зависимости сценария страницы не загрузились после максимального числа попыток. Статус: ${JSON.stringify(dependencies)}`));
          } else {
            retry = setTimeout(checkScript, 200);
          }
        }
      } catch (error) {
        if (settled) return;
        if (attempts >= maxAttempts) {
          finish(new Error(`Не удалось проверить сценарий страницы: ${error.message}`));
        } else {
          retry = setTimeout(checkScript, 200);
        }
      }
    };

    checkScript();
  });
}

/**
 * Function injected into the page to run accessibility checks
 */
async function performAccessibilityCheck(options = {}) {
  try {
    if (typeof runA11yChecks === 'function') {
      return await runA11yChecks(options);
    } else {
      throw new Error('Функция runA11yChecks не найдена');
    }
  } catch (error) {
    console.error('Ошибка в performAccessibilityCheck:', error);
    return {
      error: error.message,
      issues: [],
      summary: { total: 0, errors: 1, warnings: 0 }
    };
  }
}

/**
 * Generate report in content script context
 * @param {Object} data - Accessibility check data
 * @param {string} format - Report format
 */
function generateReportInContentScript(data, format) {
  try {
    if (typeof ReportGenerator === 'undefined') {
      throw new Error('ReportGenerator недоступен');
    }
    
    const generator = new ReportGenerator();
    return generator.generate(data, format);
  } catch (error) {
    console.error('Ошибка формирования отчёта в сценарии страницы:', error);
    throw new Error(`Ошибка формирования отчёта: ${error.message}`);
  }
}

/**
 * Validate HTTP URL format
 * @param {string} string - URL to validate
 */
function isValidHttpUrl(string) {
  try {
    const url = new URL(string);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch (_) {
    return false;
  }
}
