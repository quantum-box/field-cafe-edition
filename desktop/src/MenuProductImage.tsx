import { useState } from 'react'

/** Reserve a consistent photo area, including products without a usable photo. */
export default function MenuProductImage({ src, name }: { src?: string; name: string }) {
  const [failed, setFailed] = useState<string | null>(null)
  return (
    <div className="menu-product-visual">
      {src && failed !== src ? (
        <img src={src} alt={name} loading="lazy" onError={() => setFailed(src)} />
      ) : (
        <span className="menu-product-placeholder" aria-label={`${name}の写真を表示できません`}>
          <svg viewBox="0 0 48 48" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
            <circle cx="24" cy="24" r="15" /><circle cx="24" cy="24" r="10" />
            <path d="M4 9v9c0 3 4 3 4 0V9M6 9v30M42 9v30M42 9c-5 6-5 13 0 13" />
          </svg>
          <span>写真なし</span>
        </span>
      )}
    </div>
  )
}
