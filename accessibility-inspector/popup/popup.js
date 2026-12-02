document.addEventListener('DOMContentLoaded', function() {
  // DOM elements
  const urlInput = document.getElementById('url-input');
  const formatSelect = document.getElementById('format-select');
  const scenarioChecks = document.getElementById('scenario-checks');
  const checkBtn = document.getElementById('check-btn');
  const statusDiv = document.getElementById('status');
  const resultsDiv = document.getElementById('results');
  // const reportContent = document.getElementById('report-content');
  const downloadBtn = document.getElementById('download-btn');
  const copyBtn = document.getElementById('copy-btn');
  const summaryStats = document.getElementById('summary-stats');
  const buttonText = checkBtn.querySelector('.button-text');
  const loadingSpinner = checkBtn.querySelector('.loading-spinner');
  const openReport = document.getElementById("open-report");

  // Current report data
  let currentReport = null;
  let statusTimer;

  // Initialize popup
  init();

  function init() {
    // Set up event listeners
    checkBtn.addEventListener('click', startCheck);
    downloadBtn.addEventListener('click', downloadReport);
    copyBtn.addEventListener('click', copyReportToClipboard);
    openReport.addEventListener('click', openReportAsWindow);
    urlInput.addEventListener('keypress', handleUrlInputKeypress);

    // Load saved data
    loadSavedData();

    // Подставляем текущий URL автоматически
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      if (tabs.length > 0 && isValidUrl(tabs[0].url)) {
        urlInput.value = tabs[0].url;
      }
    });

    // Set focus to URL input
    urlInput.focus();
  }

  function handleUrlInputKeypress(event) {
    if (event.key === 'Enter') {
      startCheck();
    }
  }

  function loadSavedData() {
    chrome.storage.local.get(['lastUrl', 'lastFormat'], function(result) {
      if (result.lastUrl) urlInput.value = result.lastUrl;
      if (result.lastFormat) formatSelect.value = result.lastFormat;
    });
  }

  function saveCurrentData() {
    chrome.storage.local.set({
      lastUrl: urlInput.value,
      lastFormat: formatSelect.value
    });
  }

  function startCheck() {
    if (checkBtn.disabled) return;
    const url = urlInput.value.trim();
    const format = formatSelect.value;
    const profile = document.getElementById('profile-select').value;
    const level = document.getElementById('level-select').value;
    let workflow;
    try {
      const source = document.getElementById('workflow-input').value.trim();
      if (source) {
        if (!document.getElementById('workflow-consent').checked) throw new Error('Подтвердите разрешение действий сценария');
        workflow = JSON.parse(source);
      }
    } catch (error) {
      showStatus('Ошибка сценария: ' + error.message, 'error');
      return;
    }

    if (!url) {
      showStatus('Пожалуйста, введите URL-адрес для проверки', 'error');
      urlInput.focus();
      return;
    }

    if (!isValidUrl(url)) {
      showStatus('Пожалуйста, введите действительный URL-адрес (http:// или https://)', 'error');
      urlInput.focus();
      return;
    }

    saveCurrentData();
    setLoadingState(true);
    showStatus('Идёт проверка доступности...', 'loading');
    hideResults();

    chrome.runtime.sendMessage(
      { action: 'checkAccessibility', url, format, scenarios: scenarioChecks.checked, profile, level, workflow },
      handleResponse
    );
  }

  function handleResponse(response) {
    setLoadingState(false);

    if (chrome.runtime.lastError) {
      showStatus(`Ошибка: ${chrome.runtime.lastError.message}`, 'error');
      return;
    }

    if (response?.error) {
      showStatus(`Ошибка проверки: ${response.error}`, 'error');
      return;
    }

    if (response?.report) {
      try {
        let reportData = response.data || response.report;
        if (typeof reportData === 'string' && (reportData.trim().startsWith('{') || reportData.trim().startsWith('['))) {
          try { reportData = JSON.parse(reportData); } catch {}
        }

        if (!reportData || typeof reportData !== 'object' || !Array.isArray(reportData.issues)) throw new Error('Исходные данные отчёта недоступны');
        currentReport = reportData;
        displayResults(currentReport);
        
        showStatus('Проверка успешно завершена!', 'success');
      } catch (error) {
        showStatus(`Ошибка обработки результатов: ${error.message}`, 'error');
      }
    } else {
      showStatus('Неизвестная ошибка при проверке - данные не получены', 'error');
    }
  }

  function displayResults(report) {
    displaySummaryStats(report);
    resultsDiv.classList.remove('hidden');
    // resultsDiv.scrollIntoView({ behavior: 'smooth' });
  }

  function displaySummaryStats(reportData) {
    try {
      const summary = {
        total: reportData.issues.length,
        errors: reportData.issues.filter(issue => issue.type === 'error').length,
        warnings: reportData.issues.filter(issue => issue.type === 'warning').length
      };

      summaryStats.innerHTML = `
        <div class="stat-item">
          <span class="stat-number total">${summary.total}</span>
          <span class="stat-label">всего проблем</span>
        </div>
        <div class="stat-item">
          <span class="stat-number errors">${summary.errors}</span>
          <span class="stat-label">ошибок</span>
        </div>
        <div class="stat-item">
          <span class="stat-number warnings">${summary.warnings}</span>
          <span class="stat-label">предупреждений</span>
        </div>
      `;
    } catch {
      summaryStats.innerHTML = '<p>Ошибка загрузки статистики</p>';
    }
  }

  function downloadReport() {
    if (!currentReport) { showStatus('Нет данных для скачивания', 'error'); return; }
    try {
      const format = formatSelect.value;
      const generated = new ReportGenerator().generate(currentReport, format);
      let content, mimeType, extension;
      switch (format) {
        case 'html': content = generated; mimeType = 'text/html'; extension = 'html'; break;
        case 'text': content = generated; mimeType = 'text/plain'; extension = 'txt'; break;
        case 'markdown': content = generated; mimeType = 'text/markdown'; extension = 'md'; break;
        case 'json':
        default: content = generated; mimeType = 'application/json'; extension = 'json'; break;
      }
      const blob = new Blob([content], { type: mimeType });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `accessibility-report-${new Date().toISOString().slice(0,10)}.${extension}`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      showStatus('Отчёт скачан успешно', 'success');
    } catch (error) { showStatus(`Ошибка скачивания: ${error.message}`, 'error'); }
  }

  async function copyReportToClipboard() {
    if (!currentReport) { showStatus('Нет данных для копирования', 'error'); return; }
    try {
      const format = formatSelect.value;
      const content = new ReportGenerator().generate(currentReport, format);
      await navigator.clipboard.writeText(content);
      showStatus('Отчёт скопирован в буфер обмена', 'success');
    } catch (error) { showStatus(`Ошибка копирования: ${error.message}`, 'error'); }
  }

  function setLoadingState(isLoading) {
    if (isLoading) {
      checkBtn.disabled = true;
      buttonText.textContent = 'Проверка...';
      loadingSpinner.classList.remove('hidden');
    } else {
      checkBtn.disabled = false;
      buttonText.textContent = 'Проверить доступность';
      loadingSpinner.classList.add('hidden');
    }
  }

  function showStatus(message, type='info') {
    clearTimeout(statusTimer);
    statusDiv.textContent = message;
    statusDiv.className = `status ${type}`;
    statusDiv.classList.remove('hidden');
    if (type === 'success') statusTimer = setTimeout(() => { statusDiv.classList.add('hidden'); }, 5000);
  }

  function hideResults() { resultsDiv.classList.add('hidden'); currentReport = null; }
  function isValidUrl(string) { try { const url = new URL(string); return url.protocol === 'http:' || url.protocol === 'https:'; } catch { return false; } }
  function escapeHtml(unsafe) { if (unsafe == null) return ''; return unsafe.toString().replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;").replace(/'/g,"&#039;"); }

  async function openReportAsWindow() {
    if (!currentReport) return;
    try {
      await chrome.storage.local.set({ currentReport });
      await chrome.windows.create({ url: chrome.runtime.getURL('popup/report-popup.html'), type: 'popup', width: 900, height: 650 });
    } catch (error) { showStatus(`Ошибка открытия отчёта: ${error.message}`, 'error'); }
  }

});
