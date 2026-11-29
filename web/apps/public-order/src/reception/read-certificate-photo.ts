import { createWorker, OEM, type Worker } from 'tesseract.js'
import { readCertificateDetails, type CertificateDetails } from './certificate-details'

const MAX_IMAGE_SIDE = 2400
const OCR_TIMEOUT_MS = 60_000

async function prepareImage(file: File): Promise<Blob> {
  const bitmap = await createImageBitmap(file)
  try {
    const scale = Math.min(1, MAX_IMAGE_SIDE / Math.max(bitmap.width, bitmap.height))
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.round(bitmap.width * scale))
    canvas.height = Math.max(1, Math.round(bitmap.height * scale))
    const context = canvas.getContext('2d', { alpha: false })
    if (!context) throw new Error('Could not open the photo.')
    context.fillStyle = '#fff'
    context.fillRect(0, 0, canvas.width, canvas.height)
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
    return await new Promise((resolve, reject) => canvas.toBlob(blob => {
      if (blob) resolve(blob)
      else reject(new Error('Could not prepare the photo.'))
    }, 'image/jpeg', 0.92))
  } finally {
    bitmap.close()
  }
}

export async function readCertificatePhoto(file: File): Promise<CertificateDetails> {
  const image = await prepareImage(file)
  // Load the OCR engine and dictionaries from this app. The photo stays in the browser.
  const assetPath = new URL('/reception-ocr/v7', window.location.origin).href
  let worker: Worker | undefined
  let timeout: ReturnType<typeof setTimeout> | undefined
  let finished = false
  let reportFailure: (error: unknown) => void = () => {}
  const failure = new Promise<never>((_, reject) => {
    reportFailure = reject
    timeout = setTimeout(() => reject(new Error('The photo took too long to read.')), OCR_TIMEOUT_MS)
  })
  try {
    const reading = createWorker(['jpn', 'eng'], OEM.LSTM_ONLY, {
      workerPath: assetPath + '/worker.min.js',
      workerBlobURL: false,
      corePath: assetPath,
      langPath: assetPath,
      errorHandler: reportFailure,
    }).then(async created => {
      if (finished) {
        await created.terminate()
        return undefined
      }
      worker = created
      const result = await worker.recognize(image)
      return result.data.text
    })
    return readCertificateDetails(await Promise.race([failure, reading]) ?? '')
  } finally {
    finished = true
    clearTimeout(timeout)
    await worker?.terminate()
  }
}
