// Opening, saving and renaming: the code where a bug costs somebody their
// writing. Each test is a sequence, because that's where the bugs were: do
// this, then that, then lose the connection.
//
//   npm test

import assert from 'node:assert/strict'
import { after, beforeEach, test } from 'node:test'
import { createServer } from 'vite'

const vite = await createServer({
  configFile: false, logLevel: 'error', server: { middlewareMode: true, ws: false }, appType: 'custom'
})
after(() => vite.close())
const { FsProvider } = await vite.ssrLoadModule('/src/storage/fsaccess.ts')
const { WebdavProvider } = await vite.ssrLoadModule('/src/storage/webdav.ts')
const { decodeText, encodeText, copyName } = await vite.ssrLoadModule('/src/storage/text.ts')

const bytes = s => new TextEncoder().encode(s)
const isConflict = err => err.name === 'ConflictError'

// ---------- a stand-in Nextcloud ----------

let files, requests, fault
const LAST = 'md-editor-dav-lastfile'
const settings = { davServer: 'https://cloud.test', davUser: 'u', davPassword: 'p', davFolder: 'Notes' }
const tag = data => `"${Buffer.from(data).toString('base64').slice(-24)}-${data.length}"`
const text = name => new TextDecoder().decode(files.get(name))

function fakeFetch(url, init) {
  const name = decodeURIComponent(url.split('/Notes/')[1])
  const method = init.method ?? 'GET'
  const wants = name => init.headers[name]
  requests.push({ method, name, credentials: init.credentials, match: wants('If-Match') })
  const failed = fault?.(method, init)
  if (failed) return failed
  const have = files.get(name)
  const reply = (status, body = null, headers = {}) =>
    Promise.resolve(new Response(body, { status, headers }))
  if (method === 'GET') return have ? reply(200, have, { ETag: tag(have) }) : reply(404)
  if (method === 'PUT') {
    if (wants('If-Match') && (!have || wants('If-Match') !== tag(have))) return reply(412)
    if (wants('If-None-Match') && have) return reply(412)
    files.set(name, bytes(init.body))
    return reply(204, null, { ETag: tag(files.get(name)) })
  }
  return reply(500)
}

beforeEach(() => {
  files = new Map([['ch1.md', bytes('The whole chapter.')]])
  requests = []
  fault = null
  const store = new Map([[LAST, 'ch1.md']])
  globalThis.localStorage = {
    getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: k => store.delete(k)
  }
  globalThis.fetch = fakeFetch
})

const nextcloud = () => new WebdavProvider(() => settings, {})

test('a connection that drops mid-download leaves nothing open', async () => {
  const p = nextcloud()
  fault = () => Promise.resolve(new Response(
    new ReadableStream({ start: c => { c.enqueue(bytes('The wh')); c.error(new TypeError('network')) } }),
    { status: 200, headers: { ETag: tag(files.get('ch1.md')) } }))
  await assert.rejects(p.reopenLast())
  assert.equal(p.hasFile(), false)
  fault = null
  await assert.rejects(p.save('hello'))
  assert.equal(text('ch1.md'), 'The whole chapter.')
})

test('a change on the server is a conflict until somebody decides', async () => {
  const p = nextcloud()
  await p.reopenLast()
  files.set('ch1.md', bytes('Edited on the phone.'))
  await assert.rejects(p.save('mine'), isConflict)
  await assert.rejects(p.save('mine'), isConflict)
  assert.equal(text('ch1.md'), 'Edited on the phone.')

  assert.equal(await p.saveCopy('mine'), 'ch1 (my copy).md')
  assert.equal(await p.saveCopy('mine too'), 'ch1 (my copy 2).md')
  assert.equal(text('ch1 (my copy).md'), 'mine')
  assert.equal((await p.reload()).text, 'Edited on the phone.')
  await p.save('carrying on')
  assert.equal(text('ch1.md'), 'carrying on')
})

test('overwriting on purpose works, and the next save is guarded again', async () => {
  const p = nextcloud()
  await p.reopenLast()
  files.set('ch1.md', bytes('theirs'))
  await p.save('mine', true)
  assert.equal(text('ch1.md'), 'mine')
  files.set('ch1.md', bytes('theirs again'))
  await assert.rejects(p.save('mine'), isConflict)
})

test('a 401 is tried again without the website’s cookie', async () => {
  const p = nextcloud()
  fault = (method, init) => init.credentials !== 'omit' && Promise.resolve(new Response(null, { status: 401 }))
  assert.equal((await p.reopenLast()).text, 'The whole chapter.')
  await p.save('fine')
  assert.equal(text('ch1.md'), 'fine')
  assert.ok(requests.at(-1).match, 'the second try still checks for changes')
  fault = () => Promise.resolve(new Response(null, { status: 401 }))
  await assert.rejects(p.save('x'), err => err.name === 'RefusedError')
})

// ---------- a stand-in disk ----------

function fakeHandle(name, content) {
  const disk = { data: typeof content === 'string' ? bytes(content) : content, when: 1000 }
  const handle = {
    name, disk,
    queryPermission: async () => 'granted',
    isSameEntry: async other => other === handle,
    getFile: async () => {
      if (!disk.data) throw new DOMException('gone', 'NotFoundError')
      return new File([disk.data], name, { lastModified: disk.when })
    },
    createWritable: async () => {
      let next
      return {
        write: async d => { next = typeof d === 'string' ? bytes(d) : new Uint8Array(d) },
        close: async () => { disk.data = next; disk.when += 1000 }
      }
    },
    remove: async () => { disk.data = null }
  }
  return handle
}
const onDisk = h => new TextDecoder('utf-8', { ignoreBOM: true }).decode(h.disk.data)

async function openLocal(handle, saveAs) {
  globalThis.window = { showOpenFilePicker: async () => [handle], showSaveFilePicker: async () => saveAs }
  const p = new FsProvider()
  return [p, await p.open()]
}

test('a local file changed by a sync client is not overwritten', async () => {
  const h = fakeHandle('ch1.md', 'start'), copy = fakeHandle('copy.md', '')
  const [p] = await openLocal(h, copy)
  await p.save('one')
  await p.save('two')
  h.disk.data = bytes('from the phone'); h.disk.when += 5
  await assert.rejects(p.save('three'), isConflict)
  assert.equal(onDisk(h), 'from the phone')
  assert.equal(await p.saveCopy('three'), 'copy.md')
  assert.equal(onDisk(copy), 'three')
  await p.save('three', true)
  await p.save('four')
  assert.equal(onDisk(h), 'four')
})

test('a new date on the same text is not a conflict', async () => {
  const h = fakeHandle('ch1.md', 'start')
  const [p] = await openLocal(h)
  h.disk.when += 5
  await p.save('more')
  assert.equal(onDisk(h), 'more')
})

test('renaming doesn’t hide a change, or touch the bytes', async () => {
  const old = new Uint8Array([0x93, 0x48, 0x69, 0x94]) // “Hi” in Windows-1252
  const h = fakeHandle('old.txt', old), dest = fakeHandle('new.txt', '')
  const [p, file] = await openLocal(h, dest)
  assert.equal(file.text, '“Hi”')
  assert.match(file.notice, /Windows-1252/)
  assert.equal(await p.rename(), 'new.txt')
  assert.deepEqual([...dest.disk.data], [...old])
  assert.equal(h.disk.data, null)
  await p.save('“Hi” again')
  assert.equal(onDisk(dest), '“Hi” again')

  const a = fakeHandle('a.md', 'start'), b = fakeHandle('b.md', '')
  const [q] = await openLocal(a, b)
  a.disk.data = bytes('from the phone'); a.disk.when += 5
  await q.rename()
  await assert.rejects(q.save('mine'), isConflict)
})

test('line endings and byte-order marks survive', async () => {
  const h = fakeHandle('win.txt', '\ufeffone\r\ntwo\r\n')
  const [p, file] = await openLocal(h)
  assert.equal(file.text, 'one\ntwo\n')
  assert.equal(file.notice, undefined)
  await p.save('one\ntwo\nthree')
  assert.equal(onDisk(h), '\ufeffone\r\ntwo\r\nthree')
})

test('text round trips', () => {
  for (const s of ['', 'plain\n', 'a\r\nb\r\n', '\ufeffx', 'emoji 🐇 “quotes”\n']) {
    const { text, format, convertedFrom } = decodeText(bytes(s).buffer)
    assert.equal(convertedFrom, null)
    assert.equal(encodeText(text, format), s)
  }
  const utf16 = new Uint8Array([0xff, 0xfe, 0x48, 0, 0x69, 0])
  assert.equal(decodeText(utf16.buffer).text, 'Hi')
  assert.equal(copyName('no extension', 1), 'no extension (my copy)')
})
