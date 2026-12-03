import { useEffect, useRef, useState } from 'react'
import { imageSize, MAX_FILE_BYTES, MAX_FILES, removeUploads, sendMessage, updateNote, uploadFiles, type Block, type Note, type Upload } from './data'

export type PendingFile = { id: string; file: File; preview?: string; width?: number; height?: number }

export function usePad(userId: string) {
  const storageKey = `pad:draft:${userId}`
  const [text, setText] = useState(() => {
    try {
      const saved = localStorage.getItem(storageKey)
      if (!saved) return ''
      try { const old = JSON.parse(saved); return typeof old?.text === 'string' ? old.text : saved } catch { return saved }
    } catch { return '' }
  })
  const [files, setFiles] = useState<PendingFile[]>([])
  const [editing, setEditing] = useState<Block | null>(null)
  const [sending, setSending] = useState(false)
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null)
  const [failed, setFailed] = useState(false)
  const [notice, setNotice] = useState('')
  const [sent, setSent] = useState<Note | null>(null)
  const pending = useRef(false)
  const filesRef = useRef(files)
  filesRef.current = files
  useEffect(() => () => filesRef.current.forEach(item => item.preview && URL.revokeObjectURL(item.preview)), [])

  const change = (value: string) => {
    setText(value); setFailed(false)
    try {
      if (value) localStorage.setItem(storageKey, JSON.stringify({ text: value }))
      else localStorage.removeItem(storageKey)
    } catch { /* Local storage is optional. */ }
  }
  const addFiles = async (list: Iterable<File>) => {
    if (pending.current || editing) return
    const incoming = Array.from(list)
    const tooBig = incoming.filter(file => file.size > MAX_FILE_BYTES)
    const room = MAX_FILES - filesRef.current.length
    const accepted = incoming.filter(file => file.size <= MAX_FILE_BYTES).slice(0, Math.max(0, room))
    setNotice(tooBig.length ? `${tooBig.length === 1 ? tooBig[0].name : `${tooBig.length} files`} over the 50 MB limit` :
      accepted.length < incoming.length ? `Up to ${MAX_FILES} files per message` : '')
    if (!accepted.length) return
    const added = await Promise.all(accepted.map(async file => {
      const size = await imageSize(file)
      return { id: crypto.randomUUID(), file, preview: size.width ? URL.createObjectURL(file) : undefined, ...size }
    }))
    setFiles(previous => [...previous, ...added].slice(0, MAX_FILES))
    setFailed(false)
  }
  const removeFile = (id: string) => {
    if (pending.current) return
    setFiles(previous => {
      const item = previous.find(entry => entry.id === id)
      if (item?.preview) URL.revokeObjectURL(item.preview)
      return previous.filter(entry => entry.id !== id)
    })
  }
  const clearFiles = () => {
    filesRef.current.forEach(item => item.preview && URL.revokeObjectURL(item.preview))
    setFiles([])
  }
  const canSend = !!text.trim() || (!editing && files.length > 0) || (!!editing && !!editing.attachments?.length)
  const send = async () => {
    if (pending.current || !canSend) return false
    pending.current = true; setSending(true); setFailed(false); setNotice('')
    let uploads: Upload[] = []
    try {
      let note: Note
      if (editing) note = await updateNote(editing.id, text)
      else {
        const queued = filesRef.current
        if (queued.length) {
          setProgress({ done: 0, total: queued.length })
          uploads = await uploadFiles(userId, queued, done => setProgress({ done, total: queued.length }))
        }
        note = await sendMessage(text, uploads)
        clearFiles()
      }
      setSent(note); change(''); setEditing(null)
      return true
    } catch {
      await removeUploads(uploads)
      setFailed(true); return false
    } finally { pending.current = false; setSending(false); setProgress(null) }
  }
  return { text, files, editing, sending, progress, failed, notice, sent, canSend, change, send, addFiles, removeFile,
    edit: (block: Block) => { clearFiles(); setEditing(block); change(block.content); setNotice('') },
    cancel: () => { setEditing(null); change('') },
  }
}
