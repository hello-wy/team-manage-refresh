function accountPoolFormatDate(value) {
    if (!value) return '-';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return value;
    return date.toLocaleString('zh-CN', {
        year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit'
    });
}

async function copyAccountPoolCredential(email) {
    try {
        const credentials = await window.accountPoolCredentialStore.load(email, {fresh: true});
        if (!credentials.password) throw new Error('该账号未保存登录密码，请先补充账号凭据');
        if (!credentials.two_factor_secret) throw new Error('该账号未保存 2FA 密钥，请先补充账号凭据');
        await copyToClipboard([credentials.email || email, credentials.password, credentials.two_factor_secret].join('----'));
    } catch (error) {
        showToast(error.message || '复制账号凭据失败', 'error');
    }
}

async function importAccountPool16688(button) {
    if (!button || button.disabled) return;
    button.disabled = true;
    try {
        if (!await confirmAccountPoolAction(`将 ${button.dataset.email} 按“邮箱---密码---2FA”格式补货至系统设置中的 16688 商品吗？`)) return;
        button.setAttribute('aria-busy', 'true');
        let response, result;
        try {
            response = await fetch(`/admin/account-pool/${button.dataset.entryId}/import-16688`, {
                method: 'POST', credentials: 'same-origin', cache: 'no-store',
            });
            result = await response.json();
        } catch {
            throw new Error('16688 补货结果未确认，请先到 16688 核对库存');
        }
        if (!response.ok || !result.success) throw new Error(result.error || '16688 补货失败');
        showToast(result.message, 'success');
    } catch (error) {
        showToast(error.message || '16688 补货结果未确认，请先到 16688 核对库存', 'error');
    } finally {
        button.disabled = false;
        button.removeAttribute('aria-busy');
    }
}

async function deleteAccountPoolEntry(entryId, email) {
    if (!await confirmAccountPoolAction(`确定永久删除 ${email} 吗？账号信息和加入历史都会从数据库删除，且无法恢复。`)) return;
    try {
        const response = await fetch(`/admin/account-pool/${entryId}`, {
            method: 'DELETE', credentials: 'same-origin'
        });
        const payload = await response.json();
        if (!response.ok || !payload.success) throw new Error(payload.error || '删除失败');
        showToast(payload.message, 'success');
        await refreshAccountPoolTable();
    } catch (error) {
        showToast(error.message || '删除失败', 'error');
    }
}

const accountPoolLivenessChecks = new Map();

function updateAccountPoolLiveness(entryId, state) {
    document.querySelectorAll('.account-pool-liveness[data-entry-id]').forEach(cell => {
        if (cell.dataset.entryId !== String(entryId)) return;
        const queued = state.status === 'queued';
        const checking = state.status === 'checking';
        const busy = queued || checking;
        const badge = cell.querySelector('.status-badge');
        badge.textContent = queued ? '等待验活' : checking ? '验活中' : state.status === 'alive' ? '正常' : state.status ? '异常' : '未检测';
        badge.className = `status-badge ${busy ? 'status-pending' : state.status === 'alive' ? 'status-active' : state.status ? 'status-error' : 'status-banned'}`;
        cell.dataset.status = state.status || '';
        cell.dataset.message = state.message || '';
        cell.dataset.checkedAt = state.checkedAt || '';
        cell.setAttribute('aria-busy', String(busy));
        const reason = cell.querySelector('.account-pool-liveness-reason');
        reason.dataset.poolTooltip = state.message || '验活失败，未返回具体原因';
        reason.hidden = busy || !state.status || state.status === 'alive';
        const time = cell.querySelector('.account-pool-liveness-time');
        time.textContent = state.checkedAt ? accountPoolFormatDate(state.checkedAt) : '';
        time.hidden = !state.checkedAt;
        const button = cell.querySelector('.account-pool-entry-liveness');
        button.disabled = busy;
        button.textContent = queued ? '已排队' : checking ? '刷新中' : '刷新';
        const row = cell.closest('[data-account-pool-row]');
        const detail = row?.querySelector('[data-liveness-message]');
        const checked = row?.querySelector('[data-liveness-checked]');
        if (detail) detail.textContent = state.message;
        if (checked) checked.textContent = time.textContent || '-';
    });
}

function accountPoolLivenessPrevious(entryId) {
    const cell = [...document.querySelectorAll('.account-pool-liveness[data-entry-id]')]
        .find(cell => cell.dataset.entryId === String(entryId));
    return {status: cell?.dataset.status || '', message: cell?.dataset.message || '', checkedAt: cell?.dataset.checkedAt};
}

async function checkAccountPoolEntryLiveness(button) {
    if (!button || button.disabled) return;
    return checkAccountPoolLivenessById(button.dataset.entryId);
}

async function checkAccountPoolLivenessById(entryId, {fromQueue = false, quiet = false} = {}) {
    entryId = String(entryId);
    const pending = accountPoolLivenessChecks.get(entryId);
    if (pending && !(fromQueue && pending.status === 'queued')) return 'skipped';
    const previous = pending?.previous || accountPoolLivenessPrevious(entryId);
    const state = {status: 'checking', message: fromQueue ? '正在验证密码、2FA 与 OAuth…' : '正在验证并同步 Team…'};
    accountPoolLivenessChecks.set(entryId, state);
    updateAccountPoolLiveness(entryId, state);
    try {
        const endpoint = fromQueue ? 'liveness' : 'refresh';
        const response = await fetch(`/admin/account-pool/${entryId}/${endpoint}`, {
            method: 'POST', credentials: 'same-origin', cache: 'no-store',
            signal: AbortSignal.timeout(75000),
        });
        const result = await response.json();
        if (!response.ok || !result.success) {
            if (result.code === 'checking') {
                updateAccountPoolLiveness(entryId, previous);
                if (!quiet) showToast(result.error, 'info');
                return 'skipped';
            }
            throw new Error(result.error || result.detail || '验活失败');
        }
        const completed = {status: result.status, message: result.message, checkedAt: result.checked_at};
        accountPoolLivenessChecks.set(entryId, completed);
        updateAccountPoolLiveness(entryId, completed);
        if (!fromQueue) {
            await refreshAccountPoolTable({refreshQuotas: false});
            const refreshedRow = [...document.querySelectorAll('[data-account-pool-row]')]
                .find(row => row.dataset.accountPoolRow === entryId);
            const quotaButton = refreshedRow?.querySelector('.account-pool-quota-refresh');
            if (quotaButton) await window.refreshAccountPoolQuota?.(quotaButton);
            if (result.workspace_error) {
                showToast(`验活成功，但 Team 刷新失败：${result.workspace_error}`, 'error');
            } else {
                showToast('账号、Team 与额度授权已刷新', 'success');
            }
        }
        return result.status === 'alive' ? 'alive' : 'abnormal';
    } catch (error) {
        const message = error.name === 'TimeoutError' ? '验活请求超时，请稍后重试' : error.message || '验活失败，请重试';
        updateAccountPoolLiveness(entryId, {status: 'error', message});
        if (!quiet) showToast(message, 'error');
        return 'abnormal';
    } finally {
        accountPoolLivenessChecks.delete(entryId);
    }
}

let accountPoolLivenessBatchRunning = false;
let accountPoolLivenessTargetsLoading = false;

function updateAccountPoolLivenessControls() {
    const busy = accountPoolLivenessBatchRunning || accountPoolLivenessTargetsLoading;
    const button = document.getElementById('accountPoolCheckAllLiveness');
    if (button) {
        button.disabled = busy;
        button.setAttribute('aria-busy', String(busy));
    }
    const label = document.getElementById('accountPoolCheckAllLabel');
    if (label) label.textContent = accountPoolLivenessTargetsLoading ? '读取账号…'
        : accountPoolLivenessBatchRunning ? '验活中…' : '一键验活';
    if (typeof updateAccountPoolSelectionUi === 'function') updateAccountPoolSelectionUi();
}

async function checkAllAccountPoolLiveness() {
    if (accountPoolLivenessBatchRunning || accountPoolLivenessTargetsLoading) return;
    accountPoolLivenessTargetsLoading = true;
    updateAccountPoolLivenessControls();
    const panel = document.getElementById('accountPoolLivenessProgress');
    if (panel) {
        panel.hidden = false;
        panel.textContent = '正在读取待验活账号…';
    }
    try {
        const url = getAccountPoolTableUrl();
        url.pathname = '/admin/account-pool/liveness-targets';
        const response = await fetch(url, {
            credentials: 'same-origin', cache: 'no-store', signal: AbortSignal.timeout(30000),
        });
        const result = await response.json();
        if (!response.ok || !result.success || !Array.isArray(result.ids)) {
            throw new Error(result.error || result.detail || '读取验活账号失败');
        }
        accountPoolLivenessTargetsLoading = false;
        if (!result.ids.length) {
            if (panel) panel.textContent = '当前列表没有可验活的账号';
            return;
        }
        await checkAccountPoolBatchLiveness(result.ids, {label: '一键验活'});
    } catch (error) {
        const message = error.name === 'TimeoutError' ? '读取验活账号超时，请重试' : error.message || '读取验活账号失败';
        if (panel) panel.textContent = message;
        showToast(message, 'error');
    } finally {
        accountPoolLivenessTargetsLoading = false;
        updateAccountPoolLivenessControls();
    }
}

async function checkAccountPoolBatchLiveness(ids, {label = '批量验活'} = {}) {
    if (accountPoolLivenessBatchRunning || accountPoolLivenessTargetsLoading || !ids.length) return;
    const uniqueIds = [...new Set(ids.map(String))];
    const queue = uniqueIds.filter(id => !accountPoolLivenessChecks.has(id));
    const counts = {alive: 0, abnormal: 0, skipped: uniqueIds.length - queue.length};
    const total = uniqueIds.length;
    const panel = document.getElementById('accountPoolLivenessProgress');
    const render = () => {
        if (!panel) return;
        panel.hidden = false;
        const done = counts.alive + counts.abnormal + counts.skipped;
        panel.textContent = `${label}${done === total ? '完成' : '中'} ${done}/${total} · 正常 ${counts.alive} · 异常 ${counts.abnormal}` +
            (counts.skipped ? ` · 跳过 ${counts.skipped}（已在验活）` : '') +
            (done < total ? ' · 请保持页面打开' : '');
    };
    accountPoolLivenessBatchRunning = true;
    updateAccountPoolLivenessControls();
    for (const entryId of queue) {
        const state = {status: 'queued', message: '已加入批量验活队列', previous: accountPoolLivenessPrevious(entryId)};
        accountPoolLivenessChecks.set(entryId, state);
        updateAccountPoolLiveness(entryId, state);
    }
    render();
    let cursor = 0;
    const worker = async () => {
        while (cursor < queue.length) {
            const entryId = queue[cursor++];
            const result = await checkAccountPoolLivenessById(entryId, {fromQueue: true, quiet: true});
            counts[result]++;
            render();
        }
    };
    try {
        // Keep upstream login pressure bounded, while each row reports its own result.
        await Promise.all([worker(), worker()]);
    } finally {
        accountPoolLivenessBatchRunning = false;
        updateAccountPoolLivenessControls();
    }
}

function accountPoolTeamLabel(team) {
    return `${team.team_name || team.name || `Team #${team.id}`} · ID ${team.id}`;
}

let accountPoolTeamPickerRequestId = 0;

function accountPoolTeamStatusLabel(team) {
    const labels = {active: '可用', full: '按席位余额邀请', expired: '已过期', error: '异常', banned: '已封禁'};
    return labels[team.status] || team.status || '未知状态';
}

function accountPoolPickerSeat(team, kind) {
    const snapshot = team.seat_snapshot;
    if (!snapshot || team.seat_balance_needs_refresh) return null;
    const paid = snapshot[kind + '_paid'], remaining = snapshot[kind + '_remaining'];
    return Number.isInteger(paid) && Number.isInteger(remaining) && remaining >= 0 && remaining <= paid
        ? {paid, remaining} : null;
}

function accountPoolPickerCard(team, action, seatType) {
    const hasSeatType = ['default', 'standard', 'premium', 'prolite'].includes(seatType);
    const kind = ['premium', 'prolite'].includes(seatType) ? 'premium' : 'standard';
    const requested = accountPoolPickerSeat(team, kind);
    const disabled = action === 'invite' && (!hasSeatType || ['expired', 'banned'].includes(team.status)
        || !requested || requested.remaining < 1);
    const statusLabel = action !== 'invite' || ['expired', 'banned'].includes(team.status)
        ? accountPoolTeamStatusLabel(team)
        : !hasSeatType ? '请先选择席位类型' : !requested ? '席位待同步'
        : requested.remaining < 1 ? (kind === 'premium' ? '高级席位不足' : '标准席位不足') : '可邀请';
    const seats = ['standard', 'premium'].map(type => {
        const seat = accountPoolPickerSeat(team, type);
        const label = type === 'standard' ? '标准' : '高级';
        return '<span class="account-pool-picker-seat' + (hasSeatType && type === kind ? ' is-requested' : '') + '">' + label +
            (seat ? ' 剩余 ' + seat.remaining + ' / ' + seat.paid : ' · 待同步') + '</span>';
    }).join('');
    return '<button type="button" class="account-pool-team-picker-option" data-team-id="' + team.id + '"' +
        (disabled ? ' disabled' : '') + '><span class="account-pool-picker-heading"><strong>' +
        escapeHtml(accountPoolTeamLabel(team)) + '</strong><small>' + escapeHtml(statusLabel) +
        '</small></span><small>' + escapeHtml(team.email || 'Team 邮箱未知') + '</small>' +
        (action === 'invite' ? '<span class="account-pool-picker-seats">' + seats + '</span>' : '') +
        (team.seat_error ? '<small class="account-pool-picker-error">' + escapeHtml(team.seat_error) + '</small>' : '') + '</button>';
}

function openAccountPoolTeamPicker(entryId, email, teams, action = 'automatic_login', seatType = '') {
    const requestId = ++accountPoolTeamPickerRequestId;
    const options = document.getElementById('accountPoolTeamPickerOptions');
    document.getElementById('accountPoolTeamPickerEmail').textContent = email;
    const title = document.getElementById('accountPoolTeamPickerTitle');
    const seatPicker = document.getElementById('accountPoolInviteSeatPicker');
    const seatSelect = document.getElementById('accountPoolInviteSeatType');
    if (seatPicker) seatPicker.hidden = action !== 'invite';
    if (seatSelect) {
        seatSelect.disabled = false;
        seatSelect.value = ['default', 'premium'].includes(seatType) ? seatType : '';
        seatSelect.onchange = () => {
            if (requestId !== accountPoolTeamPickerRequestId) return;
            seatType = seatSelect.value;
            render();
        };
    }
    function render() {
        if (requestId !== accountPoolTeamPickerRequestId) return;
        if (title) title.textContent = action === 'invite'
            ? '加入 Team' + (seatType ? ' · ' + (seatType === 'premium' ? '高级席位' : '标准席位') : '') : '选择目标 Team';
        options.innerHTML = teams.length ? teams.map(team => accountPoolPickerCard(team, action, seatType)).join('')
            : '<div class="text-muted">暂无可选择的 Team。</div>';
        options.querySelectorAll('[data-team-id]').forEach(button => {
            button.addEventListener('click', () => {
                if (button.disabled) return;
                hideModal('accountPoolTeamPickerModal');
                ++accountPoolTeamPickerRequestId;
                const teamId = Number(button.dataset.teamId);
                if (action === 'invite') inviteAccountPoolEntry(entryId, email, teamId, seatType, button);
                else runAccountPoolAutomaticLogin(entryId, email, teamId, button);
            });
        });
        if (action === 'invite' && teams.some(team => team.seat_error)) {
            const retry = document.createElement('button');
            retry.type = 'button'; retry.className = 'btn btn-secondary'; retry.textContent = '重新读取席位余额';
            retry.addEventListener('click', () => openAccountPoolInvitePicker(entryId, email, seatType));
            options.appendChild(retry);
        }
    }
    render();
    showModal('accountPoolTeamPickerModal');
    if (action === 'invite') {
        const pending = teams.filter(team => team.seat_balance_needs_refresh || !team.seat_snapshot);
        const worker = async () => {
            while (pending.length && requestId === accountPoolTeamPickerRequestId) {
                const team = pending.shift();
                try {
                    const response = await fetch('/admin/teams/' + team.id + '/seats/balance', {method: 'POST', credentials: 'same-origin'});
                    const result = await response.json();
                    if (!response.ok || !result.success) throw new Error(result.error || '席位余额读取失败');
                    const balance = result.seat_balance?.balance || {};
                    team.seat_snapshot = Object.fromEntries(['standard', 'premium'].flatMap(type =>
                        ['paid', 'remaining'].map(key => [type + '_' + key, balance[type]?.known ? balance[type][key] : null])));
                    team.seat_balance_needs_refresh = false;
                    team.seat_error = '';
                } catch (error) { team.seat_error = error.message || '席位余额读取失败，请重试'; }
                render();
            }
        };
        const workers = Math.min(3, pending.length);
        for (let index = 0; index < workers; index++) worker();
    }
}

async function inviteAccountPoolEntry(entryId, email, teamId, seatType, button) {
    if (!['default', 'premium'].includes(seatType)) {
        showToast('请先选择标准或高级席位', 'error');
        return;
    }
    if (!await confirmAccountPoolAction(`确定邀请 ${email} 加入所选 Team 吗？`)) return;
    const original = button.innerHTML;
    button.disabled = true;
    button.innerHTML = '<i data-lucide="loader-circle" class="spin" aria-hidden="true"></i>';
    if (window.lucide) lucide.createIcons();
    try {
        const response = await fetch(`/admin/account-pool/${entryId}/invite`, {
            method: 'POST', credentials: 'same-origin',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({team_id: teamId, seat_type: seatType})
        });
        const payload = await response.json();
        if (!response.ok || !payload.success) throw new Error(payload.error || payload.message || '邀请失败');
        showToast(payload.message || `${email} 已发送 Team 邀请`, 'success');
        await refreshAccountPoolTable();
    } catch (error) {
        showToast(error.message || '邀请失败', 'error');
        button.disabled = false;
        button.innerHTML = original;
        if (window.lucide) lucide.createIcons();
    }
}

async function openAccountPoolInvitePicker(entryId, email, seatType) {
    const requestId = ++accountPoolTeamPickerRequestId;
    document.getElementById('accountPoolTeamPickerEmail').textContent = email;
    document.getElementById('accountPoolTeamPickerOptions').textContent = '正在读取 Team...';
    const seatPicker = document.getElementById('accountPoolInviteSeatPicker');
    const seatSelect = document.getElementById('accountPoolInviteSeatType');
    if (seatPicker) seatPicker.hidden = false;
    if (seatSelect) { seatSelect.value = seatType || ''; seatSelect.disabled = true; seatSelect.onchange = null; }
    document.getElementById('accountPoolTeamPickerTitle').textContent = '加入 Team';
    showModal('accountPoolTeamPickerModal');
    try {
        const response = await fetch('/admin/account-pool/teams', {credentials: 'same-origin'});
        if (!response.ok) throw new Error('读取 Team 失败');
        const payload = await response.json();
        if (requestId !== accountPoolTeamPickerRequestId) return;
        openAccountPoolTeamPicker(entryId, email, payload.teams, 'invite', seatType);
    } catch (error) {
        if (requestId !== accountPoolTeamPickerRequestId) return;
        hideModal('accountPoolTeamPickerModal');
        showToast(error.message, 'error');
    }
}

async function runAccountPoolAutomaticLogin(entryId, email, workspaceId, button) {
    const target = workspaceId ? `Workspace ${workspaceId}` : '当前可用账号';
    const targetHint = workspaceId ? `目标为 ${target}。` : '';
    if (!await confirmAccountPoolAction(`确定重新登录 ${email} 并导入配置的 sub2api 吗？${targetHint}`)) return;
    const original = button.innerHTML;
    button.disabled = true;
    button.innerHTML = '<i data-lucide="loader-circle" class="spin" aria-hidden="true"></i>';
    if (window.lucide) lucide.createIcons();
    try {
        const response = await fetch(`/admin/account-pool/${entryId}/automatic-login`, {
            method: 'POST', credentials: 'same-origin',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({workspace_id: workspaceId || ''})
        });
        const payload = await response.json();
        if (!response.ok || !payload.success) throw new Error(payload.error || '导入 sub2api 失败');
        showToast(`${email} 的 Sub2API 导出任务已开始`, 'success');
        await refreshAccountPoolTable();
        watchAccountPoolExportJob(payload.job_id, email);
    } catch (error) {
        showToast(error.message || '导入 sub2api 失败', 'error');
    } finally {
        button.disabled = false;
        button.innerHTML = original;
        if (window.lucide) lucide.createIcons();
    }
}

const accountPoolWatchedJobs = new Set();

async function watchAccountPoolExportJob(jobId, email) {
    if (accountPoolWatchedJobs.has(jobId)) return;
    accountPoolWatchedJobs.add(jobId);
    try {
        while (true) {
            await new Promise(resolve => setTimeout(resolve, 2000));
            const response = await fetch(`/admin/account-pool/export-jobs/${jobId}`, {
                credentials: 'same-origin', cache: 'no-store'
            });
            if (!response.ok) throw new Error('读取导出任务状态失败');
            const job = await response.json();
            if (job.status === 'pending' || job.status === 'running') continue;
            if (job.status === 'failed') throw new Error(job.error || '导入 Sub2API 失败');
            if (job.status !== 'completed') throw new Error(`未知导出状态：${job.status}`);
            showToast(`${email} 已导入 Sub2API（账户 ID ${job.account_id}）`, 'success');
            await refreshAccountPoolTable();
            break;
        }
    } catch (error) {
        showToast(error.message || '导入 Sub2API 失败', 'error');
        await refreshAccountPoolTable();
    } finally {
        accountPoolWatchedJobs.delete(jobId);
    }
}

async function exportAccountPoolJson(entryId, email, workspaceId, button) {
    if (!await confirmAccountPoolAction(`确定重新登录 ${email} 并导出最新 JSON 吗？`)) return;
    const original = button.innerHTML;
    button.disabled = true;
    button.innerHTML = '<i data-lucide="loader-circle" class="spin" aria-hidden="true"></i>';
    if (window.lucide) lucide.createIcons();
    try {
        const response = await fetch(`/admin/account-pool/${entryId}/export-json`, {
            method: 'POST', credentials: 'same-origin',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({workspace_id: workspaceId || ''})
        });
        if (!response.ok) {
            const payload = await response.json();
            throw new Error(payload.error || '导出 JSON 失败');
        }
        const blob = await response.blob();
        downloadAccountPoolJson(blob, entryId);
        showToast(`${email} 的最新 JSON 已下载`, 'success');
        await refreshAccountPoolTable();
    } catch (error) {
        showToast(error.message || '导出 JSON 失败', 'error');
    } finally {
        button.disabled = false;
        button.innerHTML = original;
        if (window.lucide) lucide.createIcons();
    }
}

function downloadAccountPoolJson(blob, entryId) {
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `sub2api-account-pool-${entryId}.json`;
    link.click();
    URL.revokeObjectURL(url);
}

let accountPoolHistoryRequest = null;
let accountPoolDetailsTrigger = null;

function closeAccountPoolDetails() {
    accountPoolHistoryRequest?.abort();
    resetAccountPoolCredentialEditor();
    hideModal('accountPoolHistoryModal');
    document.getElementById('accountPoolDetailsContent').replaceChildren();
    accountPoolDetailsTrigger?.focus();
}

async function loadAccountPoolHistory(entryId, email) {
    accountPoolHistoryRequest?.abort();
    const controller = new AbortController();
    accountPoolHistoryRequest = controller;
    const content = document.getElementById('accountPoolHistoryContent');
    const details = document.getElementById('accountPoolDetailsContent');
    const template = document.getElementById(`accountPoolDetails-${entryId}`);
    details.replaceChildren(...(template ? [template.content.cloneNode(true)] : []));
    document.getElementById('accountPoolHistoryEmail').textContent = email;
    loadAccountPoolCredentialEditor({entryId, email, signal: controller.signal});
    content.textContent = '加载中...';
    initAccountPoolRowActions();
    window.initAccountPoolRotateButtons?.();
    window.initAccountPoolWorkspaceButtons?.();
    // Close this dialog before a detail action opens its own dialog.
    details.querySelector('.account-pool-detail-actions')?.addEventListener('click', event => {
        if (event.target.closest('button:not(:disabled)')) closeAccountPoolDetails();
    }, {capture: true});
    showModal('accountPoolHistoryModal');
    if (window.lucide) lucide.createIcons();
    document.querySelector('#accountPoolHistoryModal .modal-close')?.focus();
    try {
        const response = await fetch(`/admin/account-pool/${entryId}/history`, {signal: controller.signal});
        const payload = await response.json();
        if (controller.signal.aborted) return;
        if (!response.ok || !payload.success) throw new Error(payload.error || '加载历史失败');
        renderAccountPoolHistory(content, payload.data.histories || []);
    } catch (error) {
        if (error.name === 'AbortError') return;
        content.textContent = error.message || '加载历史失败';
    }
}

function renderAccountPoolHistory(content, histories) {
    content.innerHTML = histories.length ? histories.map(history => `
        <div class="account-pool-history-item">
            <div>
                <strong>${escapeHtml(history.team_name || `Team #${history.team_id || '-'}`)}</strong>
                <div class="text-muted small">${escapeHtml(history.team_email || 'Team 邮箱未知')}</div>
            </div>
            <div class="text-muted small">加入：${accountPoolFormatDate(history.joined_at)}<br>离开：${accountPoolFormatDate(history.left_at)}</div>
        </div>
    `).join('') : '<div class="text-muted">暂无加入历史。</div>';
    if (window.lucide) lucide.createIcons();
}

function showAccountPoolImportCpaResult(payload) {
    if (payload.cpa_error) {
        showToast(payload.cpa_error, 'warning');
    } else if (payload.cpa_queued > 0) {
        showToast(`已提交 ${payload.cpa_queued} 个 CPA 导出任务，可在号池列表查看进度`, 'success');
    } else if (payload.cpa_queued === 0) {
        showToast('本次没有新增或恢复的账号，无需提交 CPA 导出任务', 'info');
    }
}

async function submitAccountPoolForm(event) {
    event.preventDefault();
    const input = document.getElementById('accountPoolEmails');
    const button = document.getElementById('accountPoolSubmitBtn');
    if (button.disabled) return;
    const content = input.value.trim();
    const rotationToggle = document.getElementById('accountPoolAutoRotate');
    const cpaToggle = document.getElementById('accountPoolAutoCpa');
    if (!content) return showToast('请先输入邮箱', 'warning');
    const controls = [button, input, rotationToggle, cpaToggle];
    controls.forEach(control => {control.disabled = true;});
    try {
        const response = await fetch('/admin/account-pool', {
            method: 'POST', headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({content, rotate_2fa: rotationToggle.checked, auto_export_cpa: cpaToggle.checked})
        });
        const payload = await response.json();
        if (!response.ok || !payload.success) throw new Error(payload.message || payload.error || '添加失败');
        showToast(payload.message, 'success');
        showAccountPoolImportCpaResult(payload);
        const profiles = payload.profiles;
        if (profiles) {
            const issues = [
                ...profiles.failed.map(item => `${item.email}：补姓名失败 · ${item.error}`),
                ...profiles.skipped.map(item => `${item.email}：未补姓名 · ${item.reason}`),
            ];
            issues.forEach(message => showToast(message, 'warning'));
        }
        input.value = '';
        cpaToggle.checked = cpaToggle.defaultChecked;
        closeAccountPoolImport();
        [...(payload.added || []), ...(payload.restored || []), ...(payload.updated || [])]
            .forEach(email => window.accountPoolCredentialStore.clear(email));
        if (payload.rotation_error) {
            showToast(payload.rotation_error, 'warning');
            startAccountPoolRotationWatch(null, [payload.rotation_error]);
        } else if (payload.rotation) {
            const rotation = payload.rotation;
            const notes = rotation.skipped.map(item => `${item.email}：跳过自动更换 · ${item.reason}`);
            if (!rotation.batch_id && !notes.length) notes.push('本次没有新增或恢复的账号，未自动更换 2FA。');
            startAccountPoolRotationWatch(rotation.batch_id, notes);
        }
        await refreshAccountPoolTable();
    } catch (error) {
        showToast(error.message || '添加失败', 'error');
    } finally {
        controls.forEach(control => {control.disabled = false;});
    }
}

function initAccountPoolColumnToggler() {
    const table = document.querySelector('.account-pool-page .data-table');
    const container = document.getElementById('accountPoolColumnToggleDropdown');
    if (!container) return;
    document.getElementById('accountPoolColumnToggleBtn').disabled = !table;
    if (!table) {
        container.replaceChildren();
        closeAccountPoolColumnDropdown();
        return;
    }

    const storageKey = 'account_pool_list_columns_v7';
    const hiddenColumns = loadAccountPoolHiddenColumns(storageKey);
    container.innerHTML = '<div class="dropdown-header">显示/隐藏列</div>';

    table.querySelectorAll('thead th').forEach((header, index) => {
        const label = header.innerText.trim();
        if (!label || label === '操作' || header.querySelector('input[type="checkbox"]')) return;

        const visible = !hiddenColumns.has(index);
        setAccountPoolColumnVisibility(table, index, visible);

        const item = document.createElement('label');
        item.className = 'dropdown-item';
        item.innerHTML = `<input type="checkbox" ${visible ? 'checked' : ''}><span>${escapeHtml(label)}</span>`;
        item.querySelector('input').addEventListener('change', (event) => {
            const nextVisible = event.target.checked;
            setAccountPoolColumnVisibility(table, index, nextVisible);
            if (nextVisible) hiddenColumns.delete(index);
            else hiddenColumns.add(index);
            localStorage.setItem(storageKey, JSON.stringify([...hiddenColumns].sort((a, b) => a - b)));
        });
        container.appendChild(item);
    });
}

function loadAccountPoolHiddenColumns(storageKey) {
    const stored = localStorage.getItem(storageKey);
    if (!stored) return new Set();

    try {
        const parsed = JSON.parse(stored);
        if (!Array.isArray(parsed)) throw new TypeError('列偏好不是数组');
        return new Set(parsed.filter(Number.isInteger));
    } catch (error) {
        console.error('账号池列设置偏好无效，已重置。', error);
        localStorage.removeItem(storageKey);
        showToast('列设置偏好无效，已重置', 'warning');
        return new Set();
    }
}

function setAccountPoolColumnVisibility(table, index, visible) {
    const hidden = !visible;
    table.querySelectorAll(
        `thead th:nth-child(${index + 1}), tbody tr td:nth-child(${index + 1})`
    ).forEach((cell) => {
        cell.hidden = hidden;
    });
}

function closeAccountPoolColumnDropdown() {
    const menu = document.getElementById('accountPoolColumnToggleDropdown');
    const button = document.getElementById('accountPoolColumnToggleBtn');
    menu?.classList.remove('show');
    button?.setAttribute('aria-expanded', 'false');
}

function toggleAccountPoolColumnDropdown(button) {
    const menu = document.getElementById('accountPoolColumnToggleDropdown');
    if (!menu) return;

    const shouldShow = !menu.classList.contains('show');
    closeFloatingDropdowns();
    button.setAttribute('aria-expanded', 'false');
    if (!shouldShow) return;

    menu.classList.add('show');
    button.setAttribute('aria-expanded', 'true');
    positionAccountPoolColumnDropdown(menu, button);
    requestAnimationFrame(() => positionAccountPoolColumnDropdown(menu, button));
}

function positionAccountPoolColumnDropdown(menu, button) {
    positionFloatingDropdown(menu, button);
    menu.style.maxHeight = `${Math.max(120, window.innerHeight - 32)}px`;
    menu.style.overflowY = 'auto';
    const rect = menu.getBoundingClientRect();
    if (rect.bottom > window.innerHeight - 16) {
        menu.style.top = `${Math.max(16, window.innerHeight - rect.height - 16)}px`;
    }
}

function initAccountPoolColumnDropdown() {
    const menu = document.getElementById('accountPoolColumnToggleDropdown');
    const button = document.getElementById('accountPoolColumnToggleBtn');
    if (!menu || !button) return;

    button.addEventListener('click', () => toggleAccountPoolColumnDropdown(button));
    document.addEventListener('click', (event) => {
        if (!menu.classList.contains('show')) return;
        if (button.contains(event.target) || menu.contains(event.target)) return;
        closeAccountPoolColumnDropdown();
    });
    document.addEventListener('keydown', (event) => {
        if (event.key === 'Escape') closeAccountPoolColumnDropdown();
    });
    window.addEventListener('resize', () => {
        if (menu.classList.contains('show')) positionAccountPoolColumnDropdown(menu, button);
    });
    window.addEventListener('scroll', () => {
        if (menu.classList.contains('show')) positionAccountPoolColumnDropdown(menu, button);
    }, true);
}

let accountPoolTableRequest = null;
let accountPoolRequestedUrl = null;

function getAccountPoolTableUrl({page, perPage, statusFilter, search, teamFilter, seatFilter, rotationFilter, livenessFilter, sortBy, sortOrder} = {}) {
    const url = new URL('/admin/account-pool', window.location.origin);
    const current = new URLSearchParams(accountPoolRequestedUrl?.search ?? window.location.search);
    const searchInput = document.querySelector('#accountPoolSearchForm input[name="search"]');
    const size = document.getElementById('accountPoolPageSize');
    for (const [key, value] of Object.entries({
        page: page ?? current.get('page') ?? 1,
        per_page: perPage ?? current.get('per_page') ?? size?.value ?? 20,
        search: search ?? current.get('search') ?? searchInput?.value?.trim() ?? '',
        status_filter: statusFilter ?? current.get('status_filter') ?? '',
        team_filter: teamFilter ?? current.get('team_filter') ?? '',
        seat_filter: seatFilter ?? current.get('seat_filter') ?? '',
        rotation_filter: rotationFilter ?? current.get('rotation_filter') ?? '',
        liveness_filter: livenessFilter ?? current.get('liveness_filter') ?? '',
        sort_by: sortBy ?? current.get('sort_by') ?? 'joined',
        sort_order: sortOrder ?? current.get('sort_order') ?? 'desc',
    })) url.searchParams.set(key, String(value));
    return url;
}

function syncAccountPoolFilters(fragment, url) {
    const total = document.getElementById('accountPoolTotal');
    const nextTotal = fragment.getElementById('accountPoolTotal');
    if (total && nextTotal) total.textContent = nextTotal.textContent;
    const filters = document.getElementById('accountPoolFilters');
    const nextFilters = fragment.getElementById('accountPoolFilters');
    const advancedOpen = document.getElementById('accountPoolAdvancedFilters')?.open;
    if (filters && nextFilters) filters.replaceChildren(...nextFilters.childNodes);
    const advanced = document.getElementById('accountPoolAdvancedFilters');
    if (advanced) advanced.open = Boolean(advancedOpen);
    const form = document.getElementById('accountPoolSearchForm');
    for (const key of ['search', 'team_filter', 'seat_filter', 'rotation_filter', 'liveness_filter', 'status_filter', 'sort_by', 'sort_order', 'per_page']) {
        if (form?.elements[key]) form.elements[key].value = url.searchParams.get(key) || '';
    }
}

function sortAccountPoolTable(sortBy) {
    const params = getAccountPoolTableUrl().searchParams;
    const descending = params.get('sort_by') === sortBy && params.get('sort_order') !== 'desc';
    return refreshAccountPoolTable({page: 1, sortBy, sortOrder: descending ? 'desc' : 'asc'});
}

function initAccountPoolFilters() {
    document.addEventListener('click', event => {
        const button = event.target.closest('.account-pool-sort[data-sort-by]');
        if (button) sortAccountPoolTable(button.dataset.sortBy);
        document.querySelectorAll('.account-pool-menu[open]').forEach(menu => {
            if (!menu.contains(event.target) && !event.target.closest('#accountPoolColumnToggleDropdown')) menu.open = false;
        });
    });
    document.addEventListener('keydown', event => {
        if (event.key !== 'Escape') return;
        document.querySelectorAll('.account-pool-menu[open]').forEach(menu => {
            menu.open = false;
            if (menu.contains(document.activeElement)) menu.querySelector('summary')?.focus();
        });
    });
    document.getElementById('accountPoolRefreshList')?.addEventListener('click', () => refreshAccountPoolTable());
    document.getElementById('accountPoolCheckAllLiveness')?.addEventListener('click', checkAllAccountPoolLiveness);
    document.getElementById('accountPoolFilters')?.addEventListener('click', event => {
        const link = event.target.closest('a[href]');
        if (!link || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        const params = new URL(link.href).searchParams;
        const kind = link.dataset.filterKind;
        const filters = kind === 'reset' ? {teamFilter: '', seatFilter: '', rotationFilter: '', livenessFilter: '', statusFilter: '', search: ''}
            : kind === 'team' ? {teamFilter: params.get('team_filter') || '', statusFilter: ''}
            : {seatFilter: params.get('seat_filter') || ''};
        refreshAccountPoolTable({page: 1, ...filters});
    });
    document.getElementById('accountPoolFilters')?.addEventListener('change', event => {
        if (event.target.id === 'accountPoolTeamFilter') {
            refreshAccountPoolTable({page: 1, teamFilter: event.target.value, statusFilter: ''});
        }
        if (event.target.id === 'accountPoolSeatFilter') {
            refreshAccountPoolTable({page: 1, seatFilter: event.target.value});
        }
        if (event.target.id === 'accountPoolLivenessFilter') {
            refreshAccountPoolTable({page: 1, livenessFilter: event.target.value});
        }
        if (event.target.id === 'accountPoolRotationFilter') {
            refreshAccountPoolTable({page: 1, rotationFilter: event.target.value});
        }
    });
    document.getElementById('accountPoolSearchForm')?.addEventListener('submit', event => {
        event.preventDefault();
        refreshAccountPoolTable({page: 1, search: event.currentTarget.elements.search.value});
    });
}

function closeAccountPoolImport() {
    document.getElementById('accountPoolImportDialog')?.close();
}

function initAccountPoolImport() {
    const dialog = document.getElementById('accountPoolImportDialog');
    if (!dialog) return;
    const toggle = document.getElementById('accountPoolImportToggle');
    toggle?.addEventListener('click', () => {
        if (!dialog.open) dialog.showModal();
        document.getElementById('accountPoolEmails')?.focus();
    });
    dialog.querySelectorAll('[data-close-pool-import]').forEach(button => {
        button.addEventListener('click', closeAccountPoolImport);
    });
    dialog.addEventListener('close', () => toggle?.focus());
    dialog.addEventListener('click', event => {
        if (event.target !== dialog) return;
        const rect = dialog.getBoundingClientRect();
        if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) {
            closeAccountPoolImport();
        }
    });
}

async function refreshAccountPoolTable(options = {}) {
    const region = document.getElementById('accountPoolTableRegion');
    if (!region) return;
    accountPoolTableRequest?.abort();
    const controller = new AbortController();
    accountPoolTableRequest = controller;
    const url = getAccountPoolTableUrl(options);
    accountPoolRequestedUrl = url;
    region.classList.add('is-loading');
    try {
        const response = await fetch(url, {
            credentials: 'same-origin',
            headers: {'X-Requested-With': 'XMLHttpRequest'},
            signal: controller.signal,
        });
        if (!response.ok) throw new Error('账号列表加载失败');
        const html = await response.text();
        const documentFragment = new DOMParser().parseFromString(html, 'text/html');
        const nextRegion = documentFragment.getElementById('accountPoolTableRegion');
        if (!nextRegion) throw new Error('账号列表响应格式错误');
        if (controller.signal.aborted) return;
        if (Number(nextRegion.dataset.currentPage) > Number(nextRegion.dataset.totalPages)) {
            await refreshAccountPoolTable({...options, page: Number(nextRegion.dataset.totalPages)});
            return;
        }
        const nextPage = documentFragment.getElementById('accountPoolSearchForm');
        for (const key of ['team_filter', 'seat_filter', 'rotation_filter', 'liveness_filter', 'status_filter', 'sort_by', 'sort_order', 'per_page']) {
            if (nextPage?.elements[key]) url.searchParams.set(key, nextPage.elements[key].value);
        }
        url.searchParams.set('page', nextRegion.dataset.currentPage);
        const previous = new URLSearchParams(window.location.search);
        if (['team_filter', 'seat_filter', 'rotation_filter', 'liveness_filter', 'status_filter', 'search'].some(key =>
            (previous.get(key) || '') !== (url.searchParams.get(key) || ''))) {
            window.clearAccountPoolSelection?.();
        }
        region.replaceWith(nextRegion);
        syncAccountPoolFilters(documentFragment, url);
        const count = documentFragment.querySelector('.account-pool-page-header .page-meta-pill');
        const currentCount = document.querySelector('.account-pool-page-header .page-meta-pill');
        if (count && currentCount) currentCount.replaceWith(count);
        window.history.replaceState({}, '', url);
        initAccountPoolRowActions({refreshQuotas: options.refreshQuotas !== false});
        initAccountPoolExportJobs();
        initAccountPoolPageSizeControl();
        initAccountPoolColumnToggler();
        window.initAccountPoolWorkspaceButtons?.();
        window.initAccountPoolRotateButtons?.();
        window.initAccountPoolBatchSelection?.();
        if (window.lucide) lucide.createIcons();
        formatQuotaResetTimes();
        if (options.scrollToTable) nextRegion.scrollIntoView({block: 'start'});
    } catch (error) {
        if (error.name !== 'AbortError') showToast(error.message || '账号列表加载失败', 'error');
    } finally {
        if (accountPoolTableRequest === controller) {
            accountPoolRequestedUrl = null;
            document.getElementById('accountPoolTableRegion')?.classList.remove('is-loading');
        }
    }
}
window.refreshAccountPoolTable = refreshAccountPoolTable;

function initAccountPoolActionTooltips() {
    const tooltip = document.createElement('div');
    tooltip.id = 'accountPoolActionTooltip';
    tooltip.className = 'account-pool-action-tooltip';
    tooltip.setAttribute('role', 'tooltip');
    tooltip.hidden = true;
    document.body.appendChild(tooltip);
    let active = null;
    let described = null;

    const hide = () => {
        tooltip.hidden = true;
        described?.removeAttribute('aria-describedby');
        active = null;
        described = null;
    };
    const show = event => {
        const trigger = event.target.closest?.('[data-pool-tooltip]');
        if (!trigger || trigger === active) return;
        hide();
        active = trigger;
        described = trigger.hasAttribute('tabindex') ? trigger : trigger.querySelector('button');
        described?.setAttribute('aria-describedby', tooltip.id);
        tooltip.textContent = trigger.dataset.poolTooltip;
        tooltip.hidden = false;
        const anchor = trigger.getBoundingClientRect();
        const box = tooltip.getBoundingClientRect();
        const left = Math.max(12, Math.min(anchor.left + (anchor.width - box.width) / 2, window.innerWidth - box.width - 12));
        const top = anchor.top >= box.height + 20 ? anchor.top - box.height - 8 : anchor.bottom + 8;
        tooltip.style.left = `${left}px`;
        tooltip.style.top = `${top}px`;
    };
    const leave = event => {
        if (active && !active.contains(event.relatedTarget)) hide();
    };
    // Wrappers also receive pointer events when the enclosed button is disabled.
    document.addEventListener('pointerover', show);
    document.addEventListener('pointerout', leave);
    document.addEventListener('focusin', show);
    document.addEventListener('focusout', leave);
    document.addEventListener('click', hide);
    document.addEventListener('keydown', event => { if (event.key === 'Escape') hide(); });
    window.addEventListener('scroll', hide, true);
    window.addEventListener('resize', hide);
}

function initAccountPoolRowActions({refreshQuotas = true} = {}) {
    document.querySelectorAll('.account-pool-16688-button').forEach(button => {
        if (button.dataset.bound === 'true') return;
        button.dataset.bound = 'true';
        button.addEventListener('click', () => importAccountPool16688(button));
    });
    document.querySelectorAll('.account-pool-entry-liveness').forEach(button => {
        if (button.dataset.bound === 'true') return;
        button.dataset.bound = 'true';
        button.addEventListener('click', () => checkAccountPoolEntryLiveness(button));
    });
    for (const [entryId, state] of accountPoolLivenessChecks) updateAccountPoolLiveness(entryId, state);
    updateAccountPoolCountdowns();
    if (refreshQuotas) window.initAccountPoolQuota?.();
    document.querySelectorAll('.account-pool-history-btn').forEach(button => {
        if (button.dataset.bound === 'true') return;
        button.dataset.bound = 'true';
        button.addEventListener('click', () => {
            accountPoolDetailsTrigger = button;
            loadAccountPoolHistory(button.dataset.entryId, button.dataset.email);
        });
    });
    document.querySelectorAll('.account-pool-invite-button').forEach(button => {
        if (button.dataset.bound === 'true') return;
        button.dataset.bound = 'true';
        button.addEventListener('click', () => {
            openAccountPoolInvitePicker(
                button.dataset.entryId,
                button.dataset.email,
                '',
            );
        });
    });
    document.querySelectorAll('.account-pool-auto-login-button').forEach(button => {
        if (button.dataset.bound === 'true') return;
        button.dataset.bound = 'true';
        button.addEventListener('click', () => runAccountPoolAutomaticLogin(
            button.dataset.entryId,
            button.dataset.email,
            button.dataset.workspaceId || '',
            button,
        ));
    });
    document.querySelectorAll('.account-pool-json-export-button').forEach(button => {
        if (button.dataset.bound === 'true') return;
        button.dataset.bound = 'true';
        button.addEventListener('click', () => exportAccountPoolJson(
            button.dataset.entryId,
            button.dataset.email,
            button.dataset.workspaceId || '',
            button,
        ));
    });
}

function accountPoolCountdownLabel(value, now = Date.now()) {
    const deadline = Date.parse(value);
    if (!Number.isFinite(deadline)) return '下线倒计时待确认';
    if (deadline <= now) return '等待下线执行';
    const seconds = Math.ceil((deadline - now) / 1000);
    const hours = Math.floor(seconds / 3600);
    const minutes = Math.floor(seconds % 3600 / 60);
    return `下线倒计时 ${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
}

function updateAccountPoolCountdowns() {
    document.querySelectorAll('[data-exit-at]').forEach(node => {
        node.textContent = accountPoolCountdownLabel(node.dataset.exitAt);
    });
}

function initAccountPoolExportJobs() {
    window.initCpaExportJobs?.();
    document.querySelectorAll('.account-pool-export-status').forEach(label => {
        if (label.dataset.status === 'pending' || label.dataset.status === 'running') {
            const email = label.closest('[data-account-pool-row]')?.dataset.email || '账号';
            watchAccountPoolExportJob(Number(label.dataset.jobId), email);
        }
    });
}

function initAccountPoolPageSizeControl() {
    const region = document.getElementById('accountPoolTableRegion');
    if (region && region.dataset.paginationBound !== 'true') {
        region.dataset.paginationBound = 'true';
        region.addEventListener('click', event => {
            const link = event.target.closest('.pagination a[href]');
            if (!link || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
            event.preventDefault();
            refreshAccountPoolTable({page: Number(new URL(link.href).searchParams.get('page')) || 1, scrollToTable: true});
        });
    }
    const control = document.getElementById('accountPoolPageSize');
    if (!control || control.dataset.bound === 'true') return;
    control.dataset.bound = 'true';
    control.addEventListener('change', event => {
        refreshAccountPoolTable({page: 1, perPage: event.target.value, scrollToTable: true});
    });
}

document.addEventListener('DOMContentLoaded', () => {
    setInterval(updateAccountPoolCountdowns, 1000);
    initAccountPoolActionTooltips();
    const detailsModal = document.getElementById('accountPoolHistoryModal');
    detailsModal?.addEventListener('click', event => {
        if (event.target === detailsModal) closeAccountPoolDetails();
    });
    detailsModal?.addEventListener('keydown', event => {
        if (event.key === 'Escape') {
            event.preventDefault();
            closeAccountPoolDetails();
        } else if (event.key === 'Tab') {
            const controls = [...detailsModal.querySelectorAll('button:not(:disabled), a[href], input:not(:disabled), select:not(:disabled)')]
                .filter(control => control.getClientRects().length);
            const first = controls[0];
            const last = controls[controls.length - 1];
            if (event.shiftKey && document.activeElement === first) {
                event.preventDefault();
                last?.focus();
            } else if (!event.shiftKey && document.activeElement === last) {
                event.preventDefault();
                first?.focus();
            }
        }
    });
    document.getElementById('accountPoolForm')?.addEventListener('submit', submitAccountPoolForm);
    initAccountPoolRowActions();
    initAccountPoolExportJobs();
    initAccountPoolPageSizeControl();
    initAccountPoolFilters();
    initAccountPoolImport();
    initAccountPoolColumnToggler();
    initAccountPoolColumnDropdown();
    formatQuotaResetTimes();
});
