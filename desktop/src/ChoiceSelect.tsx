import type { KeyboardEvent } from 'react'

type Choice = { value: string; label: string; disabled?: boolean }

export function ChoiceSelect({ value, options, onChange, label }: {
  value: string
  options: Choice[]
  onChange: (value: string) => void
  label: string
}) {
  const enabledOptions = options.filter((option) => !option.disabled)
  const selectedIndex = enabledOptions.findIndex((option) => option.value === value)
  function handleKeyDown(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    let nextIndex = index
    switch (event.key) {
      case 'ArrowRight':
      case 'ArrowDown': nextIndex = (index + 1) % enabledOptions.length; break
      case 'ArrowLeft':
      case 'ArrowUp': nextIndex = (index - 1 + enabledOptions.length) % enabledOptions.length; break
      case 'Home': nextIndex = 0; break
      case 'End': nextIndex = enabledOptions.length - 1; break
      default: return
    }
    event.preventDefault()
    const buttons = event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="radio"]:not(:disabled)')
    buttons?.[nextIndex]?.focus()
    onChange(enabledOptions[nextIndex].value)
  }
  return <div className="choice-select" role="radiogroup" aria-label={label}>
    {options.map((option) => <button
      key={option.value}
      type="button"
      role="radio"
      aria-label={option.label}
      aria-checked={option.value === value}
      disabled={option.disabled}
      tabIndex={!option.disabled && enabledOptions.indexOf(option) === (selectedIndex < 0 ? 0 : selectedIndex) ? 0 : -1}
      onClick={() => onChange(option.value)}
      onKeyDown={(event) => handleKeyDown(event, enabledOptions.indexOf(option))}
    >{option.label}</button>)}
  </div>
}
