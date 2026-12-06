/**
 * Versions → "Compare to current version" for text files, as a diff.
 *
 * The Versions sidebar tab offers that entry for every type the Viewer lists in
 * OCA.Viewer.mimetypesCompare, and then calls OCA.Viewer.compare(current, version).
 * For text we add the types to that list and answer the call ourselves: both
 * versions are fetched over WebDAV and shown as a diff - removed lines red, added
 * lines green, changed words marked inside a changed line (Markdown paragraphs are
 * one long line each), unchanged stretches collapsed to a few lines of context.
 * Every other type goes to the Viewer's own comparison as before.
 */
import { diffLines, diffWordsWithSpace } from 'diff'
import './version-diff.css'

const TEXT_MIMES = [
	'text/markdown', 'text/plain', 'text/csv', 'text/html', 'text/css', 'text/org',
	'text/x-python', 'text/x-shellscript', 'text/x-c', 'text/x-c++src', 'text/x-h',
	'text/x-java-source', 'text/x-ldif', 'text/x-nfo', 'text/x-tex',
	'application/json', 'application/xml', 'application/yaml', 'application/javascript',
	'application/x-tex', 'application/x-perl', 'application/x-php', 'application/x-ipynb+json',
]
const MAX_BYTES = 5 * 1024 * 1024
const CONTEXT = 3

const t = (s, vars) => (window.t ? window.t('files_viewers', s, vars) : s)

function patch() {
	const viewer = window.OCA?.Viewer
	if (!viewer || typeof viewer.compare !== 'function' || !Array.isArray(viewer.mimetypesCompare)) {
		return false
	}
	if (viewer._fvDiffPatched) {
		return true
	}
	TEXT_MIMES.forEach((m) => {
		if (!viewer.mimetypesCompare.includes(m)) {
			viewer.mimetypesCompare.push(m)
		}
	})
	const original = viewer.compare.bind(viewer)
	viewer.compare = (current, version) => {
		if (current && version && TEXT_MIMES.includes(current.mime)) {
			openDiff(current, version)
			return
		}
		return original(current, version)
	}
	viewer._fvDiffPatched = true
	return true
}

// The Viewer may start after this bundle: try until it is there (a minute at most).
export function installVersionDiff() {
	if (patch()) {
		return
	}
	let tries = 0
	const timer = setInterval(() => {
		if (patch() || ++tries > 120) {
			clearInterval(timer)
		}
	}, 500)
}

async function fetchText(url) {
	const res = await fetch(url, {
		credentials: 'same-origin',
		cache: 'no-store',
		headers: { requesttoken: window.OC?.requestToken || '' },
	})
	if (!res.ok) {
		throw new Error(t('Could not load a version ({status})', { status: res.status }))
	}
	const len = Number(res.headers.get('Content-Length') || 0)
	if (len > MAX_BYTES) {
		throw new Error(t('Too large to compare here'))
	}
	const buf = await res.arrayBuffer()
	if (buf.byteLength > MAX_BYTES) {
		throw new Error(t('Too large to compare here'))
	}
	const bytes = new Uint8Array(buf)
	if (bytes.subarray(0, 8000).includes(0)) {
		throw new Error(t('Not a text file'))
	}
	return new TextDecoder('utf-8').decode(bytes)
}

function el(tag, cls, text) {
	const e = document.createElement(tag)
	if (cls) e.className = cls
	if (text !== undefined) e.textContent = text
	return e
}

function versionTitle(version) {
	const when = version.mtime ? new Date(version.mtime).toLocaleString() : (version.basename || '')
	return version.label ? `${version.label} (${when})` : when
}

function openDiff(current, version) {
	const overlay = el('div', 'fv-diff-overlay')
	const dialog = el('div', 'fv-diff-dialog')
	dialog.setAttribute('role', 'dialog')
	dialog.setAttribute('aria-modal', 'true')
	const head = el('div', 'fv-diff-head')
	const title = el('div', 'fv-diff-title')
	title.append(el('strong', '', current.basename || ''), el('span', 'fv-diff-sub',
		t('Changes from the version of {version} to the current version', { version: versionTitle(version) })))
	const close = el('button', 'fv-diff-close', '×')
	close.setAttribute('aria-label', t('Close'))
	head.append(title, close)
	const body = el('div', 'fv-diff-body', t('Loading …'))
	dialog.append(head, body)
	overlay.append(dialog)
	document.body.append(overlay)

	const done = () => {
		overlay.remove()
		document.removeEventListener('keydown', onKey, true)
	}
	const onKey = (e) => {
		if (e.key === 'Escape') {
			e.stopPropagation()
			done()
		}
	}
	document.addEventListener('keydown', onKey, true)
	close.addEventListener('click', done)
	overlay.addEventListener('click', (e) => { if (e.target === overlay) done() })
	close.focus()

	Promise.all([fetchText(version.source), fetchText(current.source)])
		.then(([oldText, newText]) => render(body, oldText, newText))
		.catch((e) => {
			body.textContent = ''
			body.append(el('p', 'fv-diff-error', e.message))
		})
}

/** Split a diff part into lines (the last one has no newline unless the text ends without one). */
function lines(value) {
	const l = value.split('\n')
	if (l.length > 1 && l[l.length - 1] === '') {
		l.pop()
	}
	return l
}

function render(body, oldText, newText) {
	body.textContent = ''
	if (oldText === newText) {
		body.append(el('p', 'fv-diff-same', t('No changes: the two versions are identical.')))
		return
	}
	const parts = diffLines(oldText, newText)
	let added = 0
	let removed = 0
	// Rows: {type: ' ' | '-' | '+', oldNo, newNo, text, words?}
	const rows = []
	let o = 1
	let n = 1
	for (let i = 0; i < parts.length; i++) {
		const p = parts[i]
		if (p.removed && parts[i + 1]?.added) {
			// A changed block: pair the lines, mark the changed words in each pair.
			const del = lines(p.value)
			const ins = lines(parts[i + 1].value)
			const k = Math.max(del.length, ins.length)
			const dRows = []
			const iRows = []
			for (let j = 0; j < k; j++) {
				const words = j < del.length && j < ins.length ? diffWordsWithSpace(del[j], ins[j]) : null
				if (j < del.length) dRows.push({ type: '-', oldNo: o++, text: del[j], words })
				if (j < ins.length) iRows.push({ type: '+', newNo: n++, text: ins[j], words })
			}
			rows.push(...dRows, ...iRows)
			removed += del.length
			added += ins.length
			i++
			continue
		}
		for (const line of lines(p.value)) {
			if (p.removed) {
				rows.push({ type: '-', oldNo: o++, text: line })
				removed++
			} else if (p.added) {
				rows.push({ type: '+', newNo: n++, text: line })
				added++
			} else {
				rows.push({ type: ' ', oldNo: o++, newNo: n++, text: line })
			}
		}
	}

	body.append(el('p', 'fv-diff-stats', t('{removed} lines removed, {added} lines added', { removed, added })))
	const table = el('table', 'fv-diff-table')
	const tbody = el('tbody')
	table.append(tbody)

	// Show changed rows with CONTEXT lines around them; longer unchanged stretches fold.
	const keep = rows.map(() => false)
	rows.forEach((r, i) => {
		if (r.type !== ' ') {
			for (let j = Math.max(0, i - CONTEXT); j <= Math.min(rows.length - 1, i + CONTEXT); j++) keep[j] = true
		}
	})
	let i = 0
	while (i < rows.length) {
		if (keep[i]) {
			tbody.append(rowEl(rows[i]))
			i++
			continue
		}
		const start = i
		while (i < rows.length && !keep[i]) i++
		const hidden = rows.slice(start, i)
		const fold = el('tr', 'fv-diff-fold')
		const cell = el('td', '', t('… {n} unchanged lines', { n: hidden.length }))
		cell.colSpan = 4
		fold.append(cell)
		fold.title = t('Show them')
		fold.addEventListener('click', () => {
			const frag = document.createDocumentFragment()
			hidden.forEach((r) => frag.append(rowEl(r)))
			fold.replaceWith(frag)
		})
		tbody.append(fold)
	}
	body.append(table)
}

function rowEl(r) {
	const tr = el('tr', r.type === '-' ? 'fv-diff-del' : r.type === '+' ? 'fv-diff-ins' : 'fv-diff-ctx')
	tr.append(el('td', 'fv-diff-no', r.oldNo ?? ''), el('td', 'fv-diff-no', r.newNo ?? ''), el('td', 'fv-diff-sign', r.type))
	const code = el('td', 'fv-diff-code')
	if (r.words) {
		for (const w of r.words) {
			if (r.type === '-' && w.added) continue
			if (r.type === '+' && w.removed) continue
			code.append((w.added || w.removed) ? el('span', 'fv-diff-word', w.value) : document.createTextNode(w.value))
		}
	} else {
		code.textContent = r.text
	}
	tr.append(code)
	return tr
}
