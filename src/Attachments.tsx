import { useEffect, useState } from 'react'
import { cachedSignedUrl, forgetSignedUrl, formatSize, signedUrl, type Attachment } from './data'

function useSignedUrl(path: string, download: boolean) {
  const [url, setUrl] = useState(() => cachedSignedUrl(path, download))
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    let active = true
    void signedUrl(path, download).then(value => { if (active) setUrl(value) })
    return () => { active = false }
  }, [path, download, attempt])
  return { url, retry: () => { forgetSignedUrl(path, download); setAttempt(value => value + 1) } }
}

function FileRow({ item }: { item: Attachment }) {
  const { url } = useSignedUrl(item.storage_path, true)
  const extension = item.filename.includes('.') ? item.filename.split('.').pop()!.slice(0, 4).toUpperCase() : 'FILE'
  return <a className="file-row" href={url || undefined} download={item.filename} aria-disabled={!url} onClick={event => event.stopPropagation()}>
    <span className="file-badge" aria-hidden="true">{extension}</span>
    <span className="file-name">{item.filename}</span>
    <span className="file-size muted">{formatSize(item.size_bytes)}</span>
  </a>
}

function ImageTile({ item, single }: { item: Attachment; single: boolean }) {
  const { url, retry } = useSignedUrl(item.storage_path, false)
  const [failed, setFailed] = useState(0)
  // Formats the browser cannot show (HEIC outside Safari, for example) fall back to a download row.
  if (failed > 1) return <FileRow item={item} />
  const ratio = item.width && item.height ? `${item.width} / ${item.height}` : undefined
  return <a className={`image-tile${single ? ' single' : ''}`} href={url || undefined} target="_blank" rel="noopener noreferrer" onClick={event => event.stopPropagation()} style={single && ratio ? { aspectRatio: ratio } : undefined}>
    {url ? <img src={url} alt={item.filename} loading="lazy" decoding="async" width={item.width || undefined} height={item.height || undefined}
      onError={() => { setFailed(value => value + 1); retry() }} /> : <span className="image-placeholder" />}
  </a>
}

export function Attachments({ items }: { items: Attachment[] }) {
  const images = items.filter(item => item.mime_type.startsWith('image/'))
  const files = items.filter(item => !item.mime_type.startsWith('image/'))
  return <div className="attachments">
    {!!images.length && <div className={`image-grid count-${Math.min(images.length, 3)}`}>
      {images.map(item => <ImageTile key={item.id} item={item} single={images.length === 1} />)}
    </div>}
    {files.map(item => <FileRow key={item.id} item={item} />)}
  </div>
}
