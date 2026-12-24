const $ = (id) => document.getElementById(id)
const state = {
  reviewer: null,
  devices: [],
  deviceId: '',
  state: null,
  boxId: '',
  sampleId: '',
  job: null,
  pollTimer: null,
  overview: null,
}

const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]))

async function api(path, options = {}) {
  const response = await fetch(path, { credentials: 'same-origin', ...options, headers: { 'Content-Type': 'application/json', ...(options.headers || {}) } })
  const text = await response.text()
  const data = text ? JSON.parse(text) : {}
  if (response.status === 401) {
    showLogin()
    throw new Error(data.error || '请重新输入邀请码')
  }
  if (!response.ok) throw new Error(data.error || `请求失败 ${response.status}`)
  return data
}

function showLogin(message = '') {
  $('login').classList.remove('hidden')
  $('app').classList.add('hidden')
  $('loginError').textContent = message
  $('inviteCode').focus()
}

function showApp() {
  $('login').classList.add('hidden')
  $('app').classList.remove('hidden')
  $('reviewer').textContent = state.reviewer || ''
}

function statusLabel(value) {
  return {
    assigned: '已自动赋值',
    review: '待复核',
    unreadable: '无法辨认',
    confirmed: '已人工确认',
  }[value] || '待识别'
}

function statusClass(value) {
  return ['assigned', 'confirmed', 'review', 'unreadable'].includes(value) ? value : ''
}

function boxSamples(boxId) {
  return state.state?.samples?.filter((sample) => sample.boxId === boxId) || []
}

function boxCounts(box) {
  const samples = boxSamples(box.id)
  return {
    total: samples.length,
    pending: samples.filter((sample) => !sample.code && !sample.recognition).length,
    review: samples.filter((sample) => sample.recognition && ['review', 'unreadable'].includes(sample.recognition.status)).length,
    confirmed: samples.filter((sample) => sample.code && (!sample.recognition || ['assigned', 'confirmed'].includes(sample.recognition.status))).length,
  }
}

function renderDeviceSelect() {
  const select = $('device')
  select.innerHTML = state.devices.map((device) => `<option value="${esc(device.id)}">${esc(device.name || device.id)}</option>`).join('')
  select.value = state.deviceId
  select.onchange = () => {
    state.deviceId = select.value
    state.boxId = ''
    state.sampleId = ''
    loadState()
  }
}

function renderBoxes() {
  const boxes = state.state?.boxes || []
  $('boxList').innerHTML = boxes.map((box) => {
    const counts = boxCounts(box)
    const percent = counts.total ? Math.round((counts.confirmed / counts.total) * 100) : 0
    return `<button type="button" class="boxItem ${box.id === state.boxId ? 'selected' : ''}" data-box="${esc(box.id)}">
      <strong>${esc(box.name)}</strong>
      <small>${counts.total} 条，待识别 ${counts.pending}，待复核 ${counts.review}，已确认 ${counts.confirmed}</small>
      <span class="boxProgress"><span style="width:${percent}%"></span></span>
    </button>`
  }).join('')
  for (const button of $('boxList').querySelectorAll('[data-box]')) {
    button.onclick = () => {
      state.boxId = button.dataset.box
      state.sampleId = boxSamples(state.boxId)[0]?.id || ''
      renderBoxes()
      renderSamples()
      renderDetail()
    }
  }
}

function renderSamples() {
  const box = state.state?.boxes?.find((item) => item.id === state.boxId)
  const samples = boxSamples(state.boxId)
  const counts = box ? boxCounts(box) : { total: 0, pending: 0, review: 0, confirmed: 0 }
  const project = state.state?.projects?.find((item) => item.id === box?.projectId)
  $('boxTitle').textContent = box ? box.name : '选择盒子'
  $('boxMeta').textContent = box ? `${project?.name || '未分项目'}，共 ${counts.total} 条，待识别 ${counts.pending}，待复核 ${counts.review}，已确认 ${counts.confirmed}` : ''
  $('recognize').disabled = !box || counts.pending === 0 || !state.visionConfigured || Boolean(state.job && state.job.status === 'running')
  $('export').href = state.deviceId ? `/api/web/export?device=${encodeURIComponent(state.deviceId)}` : '#'
  $('sampleList').innerHTML = samples.length ? samples.map((sample) => {
    const recognition = sample.recognition
    const status = recognition?.status || (sample.code ? 'confirmed' : 'pending')
    const title = sample.code || (recognition?.candidates?.[0]?.text) || '待补编号'
    return `<button type="button" class="sampleItem ${sample.id === state.sampleId ? 'selected' : ''}" data-sample="${esc(sample.id)}">
      <strong>${esc(title)}</strong>
      <small>格位 ${sample.slot + 1}，${esc(statusLabel(status))}${recognition?.candidates?.length > 1 ? '，有第二候选' : ''}</small>
    </button>`
  }).join('') : '<div class="empty">这个盒子没有样本记录</div>'
  for (const button of $('sampleList').querySelectorAll('[data-sample]')) {
    button.onclick = () => {
      state.sampleId = button.dataset.sample
      renderSamples()
      renderDetail()
    }
  }
}

function renderCandidates(sample) {
  const candidates = sample.recognition?.candidates || []
  $('candidateArea').innerHTML = candidates.length ? candidates.map((candidate) => {
    const selected = String($('codeInput').value || '').toUpperCase() === candidate.text.toUpperCase()
    return `<button type="button" class="candidate ${selected ? 'selected' : ''}" data-code="${esc(candidate.text)}">${esc(candidate.text)}<small>${Math.round(candidate.confidence * 100)}%</small></button>`
  }).join('') : ''
  for (const button of $('candidateArea').querySelectorAll('[data-code]')) {
    button.onclick = () => {
      $('codeInput').value = button.dataset.code
      renderCandidates(state.state.samples.find((sample) => sample.id === state.sampleId))
    }
  }
}

function renderDetail() {
  const sample = state.state?.samples?.find((item) => item.id === state.sampleId)
  $('emptyDetail').classList.toggle('hidden', Boolean(sample))
  $('detailBody').classList.toggle('hidden', !sample)
  if (!sample) return
  const box = state.state?.boxes?.find((item) => item.id === sample.boxId)
  const project = state.state?.projects?.find((item) => item.id === box?.projectId)
  const status = sample.recognition?.status || (sample.code ? 'confirmed' : 'pending')
  $('sampleTitle').textContent = sample.code || sample.recognition?.candidates?.[0]?.text || '待补编号'
  $('sampleMeta').textContent = `${project?.name || '未分项目'}，${box?.name || ''}，格位 ${sample.slot + 1}`
  $('statusBadge').textContent = statusLabel(status)
  $('statusBadge').className = `badge ${statusClass(status)}`
  $('codeInput').value = sample.code || ''
  $('detailHint').textContent = sample.recognition
    ? `模型 ${sample.recognition.model || '未知'}，${sample.recognition.issue || '查看候选后确认或修改'}`
    : sample.photo ? '这一条还没有识别。可以运行本盒识别，或手动填写编号。' : '这一条没有图片。'
  $('noImage').classList.toggle('hidden', Boolean(sample.photo))
  const image = $('sampleImage')
  if (sample.photo) {
    image.src = sample.photo.url
    image.classList.remove('hidden')
  } else {
    image.removeAttribute('src')
    image.classList.add('hidden')
  }
  renderCandidates(sample)
}

async function loadState() {
  if (!state.deviceId) return
  try {
    state.state = await api(`/api/web/state?device=${encodeURIComponent(state.deviceId)}`)
    const boxes = state.state.boxes || []
    if (!boxes.some((box) => box.id === state.boxId)) {
      const first = boxes.find((box) => box.id) || null
      state.boxId = first?.id || ''
      state.sampleId = boxSamples(state.boxId)[0]?.id || ''
    }
    if (state.boxId && !boxSamples(state.boxId).some((sample) => sample.id === state.sampleId)) {
      state.sampleId = boxSamples(state.boxId)[0]?.id || ''
    }
    renderBoxes()
    renderSamples()
    renderDetail()
  } catch (error) {
    $('jobStatus').textContent = error.message
    $('jobStatus').classList.remove('hidden')
  }
}

async function loadOverview() {
  const data = await api('/api/web/overview')
  state.devices = data.devices || []
  state.visionConfigured = data.visionConfigured
  if (!state.devices.some((device) => device.id === state.deviceId)) state.deviceId = state.devices[0]?.id || ''
  const storageLabel = data.storage === 'cos' ? '腾讯 COS' : '本地文件'
  $('workspaceHint').textContent = data.visionConfigured
    ? `识别服务已连接，照片保存在${storageLabel}`
    : `识别服务尚未配置，当前只能人工填写。照片保存在${storageLabel}`
  renderDeviceSelect()
  if (state.deviceId) await loadState()
}

function setJob(job) {
  state.job = job
  $('recognize').disabled = Boolean(job && job.status === 'running')
  if (!job) {
    $('jobStatus').classList.add('hidden')
    return
  }
  $('jobStatus').classList.remove('hidden')
  $('jobStatus').textContent = job.status === 'running'
    ? `识别中 ${job.done}/${job.total}，失败 ${job.failed}`
    : job.status === 'done'
      ? `识别完成 ${job.done}/${job.total}${job.failed ? `，失败 ${job.failed}` : ''}`
      : `识别失败：${job.errors?.[0]?.message || '未知错误'}`
}

async function pollJob(id) {
  clearTimeout(state.pollTimer)
  try {
    const data = await api(`/api/web/jobs/${id}`)
    setJob(data.job)
    if (data.job.status === 'running') {
      state.pollTimer = setTimeout(() => pollJob(id), 900)
    } else {
      await loadOverview()
      await loadState()
      setJob(data.job)
    }
  } catch (error) {
    $('jobStatus').textContent = error.message
    $('jobStatus').classList.remove('hidden')
  }
}

async function startRecognition() {
  if (!state.deviceId || !state.boxId || !state.visionConfigured) return
  try {
    setJob(null)
    $('recognize').disabled = true
    const data = await api('/api/web/recognize', { method: 'POST', body: JSON.stringify({ deviceId: state.deviceId, boxId: state.boxId }) })
    setJob(data.job)
    if (data.job.status === 'running') pollJob(data.job.id)
    else { await loadOverview(); await loadState() }
  } catch (error) {
    $('jobStatus').textContent = error.message
    $('jobStatus').classList.remove('hidden')
    $('recognize').disabled = false
  }
}

async function saveReview() {
  const sample = state.state?.samples?.find((item) => item.id === state.sampleId)
  if (!sample) return
  $('reviewError').textContent = ''
  try {
    await api('/api/web/review', { method: 'POST', body: JSON.stringify({ deviceId: state.deviceId, sampleId: sample.id, code: $('codeInput').value.trim() || null }) })
    await loadOverview()
    await loadState()
  } catch (error) {
    $('reviewError').textContent = error.message
  }
}

async function boot() {
  try {
    const session = await fetch('/api/auth/session', { credentials: 'same-origin' })
    if (!session.ok) return showLogin()
    const data = await session.json()
    state.reviewer = data.reviewer
    showApp()
    await loadOverview()
  } catch {
    showLogin('无法连接服务')
  }
}

$('loginForm').onsubmit = async (event) => {
  event.preventDefault()
  $('loginError').textContent = ''
  try {
    const response = await fetch('/api/auth/invite', {
      method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: $('inviteCode').value.trim(), name: $('reviewerName').value.trim() }),
    })
    const data = await response.json()
    if (!response.ok) throw new Error(data.error || '邀请码不正确')
    state.reviewer = data.reviewer
    showApp()
    await loadOverview()
  } catch (error) {
    $('loginError').textContent = error.message
  }
}
$('logout').onclick = async () => {
  await fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin' })
  state.state = null
  state.deviceId = ''
  showLogin()
}
$('refresh').onclick = async () => {
  await loadOverview()
  $('jobStatus').classList.add('hidden')
}
$('recognize').onclick = startRecognition
$('confirm').onclick = saveReview
$('clear').onclick = () => { $('codeInput').value = '' }
$('codeInput').oninput = () => {
  const sample = state.state?.samples?.find((item) => item.id === state.sampleId)
  if (sample) renderCandidates(sample)
}
$('sampleImage').onerror = () => {
  $('sampleImage').classList.add('hidden')
  $('noImage').classList.remove('hidden')
}

boot()
