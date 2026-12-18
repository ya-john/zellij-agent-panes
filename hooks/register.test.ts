import { expect, test } from 'claude-code/testing'
import {
  closePaneArgv, logName, logOwner, newPaneArgv, openingLines, paneName, viewerArgv,
} from './register'

test('a new agent opens with its task', async () => {
  expect(openingLines('a1', 'Explore: x', 'read it', '10:00:00')).toEqual([
    '== Explore: x', '   agent a1  started 10:00:00', '> task: read it', '',
  ])
})

test('a resumed agent opens with its recent past, markers dropped, then the new message', async () => {
  const earlier = ['::cc-base::0', '== Explore: x', '> 10:00:01 Read a.txt', 'alpha', '== completed 10:00:02', '::cc-done::']
  expect(openingLines('a1', 'Explore: x', 'now b.txt', '10:05:00', earlier)).toEqual([
    '== Explore: x  (resumed)', '   agent a1  resumed 10:05:00',
    '-- earlier --', '== Explore: x', '> 10:00:01 Read a.txt', 'alpha', '== completed 10:00:02',
    '-- resumed --', '> message: now b.txt', '',
  ])
})

test('a resume of an agent never shown here still opens, with no past', async () => {
  expect(openingLines('a1', 'L', '', '10:05:00', [])).toEqual([
    '== L  (resumed)', '   agent a1  resumed 10:05:00', '-- earlier --', '-- resumed --', '',
  ])
})

test('log names carry the Claude pid, which the crash sweep reads back', async () => {
  const name = logName('4242', 'a0d594a14a7fc9551', 1_800_000_000_000)
  expect(name).toBe('4242-a0d594a14a7fc9551-mywpiww0.log')
  expect(logOwner(name)).toBe('4242')
  expect(logOwner(`${name}.tmp`)).toBe('4242')
  expect(logOwner('notes.txt')).toBe(undefined)
  expect(logOwner(logName('', 'a1', 1))).toBe('0')
})

const Z = { bin: 'zellij', session: 'work' }

test('new-pane argv pins session, tab, name and close-on-exit, then the viewer after --', async () => {
  const viewer = ['pwsh', '-File', 'v.ps1']
  expect(newPaneArgv(Z, '2', ['--direction', 'right'], 'cc:abc x', viewer)).toEqual([
    'zellij', '--session', 'work', 'action', 'new-pane', '--tab-id', '2',
    '--direction', 'right', '--name', 'cc:abc x', '--close-on-exit', '--',
    'pwsh', '-File', 'v.ps1',
  ])
})

test('the retry without a direction keeps everything else', async () => {
  expect(newPaneArgv(Z, '0', [], 'n', ['sh'])).toEqual([
    'zellij', '--session', 'work', 'action', 'new-pane', '--tab-id', '0',
    '--name', 'n', '--close-on-exit', '--', 'sh',
  ])
})

test('Windows viewer runs pwsh on viewer.ps1 with every parameter named', async () => {
  expect(viewerArgv(true, 'C:/p', 'C:/d/logs/a-1.log', 3, '42', 'cc:a t')).toEqual([
    'pwsh', '-NoLogo', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File',
    'C:/p/viewer/viewer.ps1', '-LogPath', 'C:/d/logs/a-1.log', '-Linger', '3',
    '-ParentPid', '42', '-Title', 'cc:a t',
  ])
})

test('Unix viewer runs sh on viewer.sh with positional arguments', async () => {
  expect(viewerArgv(false, '/p', '/d/a.log', 5, '7', 't')).toEqual([
    'sh', '/p/viewer/viewer.sh', '/d/a.log', '5', '7', 't',
  ])
})

test('close-pane argv targets one pane id in the session', async () => {
  expect(closePaneArgv('zellij', 'work', 'terminal_4')).toEqual([
    'zellij', '--session', 'work', 'action', 'close-pane', '--pane-id', 'terminal_4',
  ])
})

test('pane names carry the cc: prefix and are cut to 60 characters', async () => {
  expect(paneName('a0d594a14a7fc9551', 'Explore: list files')).toBe('cc:a0d594a1 Explore: list files')
  expect(paneName('abcdefgh', 'x'.repeat(100)).length).toBe(60)
})
