import PhotosUI
import SwiftUI

enum PhotoSource: String, Identifiable {
    case camera, library
    var id: String { rawValue }
}

struct PhotoMenu: View {
    let title: String
    var icon = "photo"
    @Binding var source: PhotoSource?

    var body: some View {
        Menu {
            Button { source = .library } label: { Label("写真を選ぶ", systemImage: "photo.on.rectangle") }
            if UIImagePickerController.isSourceTypeAvailable(.camera) {
                Button { source = .camera } label: { Label("写真を撮る", systemImage: "camera") }
            }
        } label: { Label(title, systemImage: icon) }
    }
}

struct PhotoPicker: UIViewControllerRepresentable {
    let source: PhotoSource
    let onPick: (Result<Data, Error>) -> Void
    @Environment(\.dismiss) private var dismiss

    func makeUIViewController(context: Context) -> UIViewController {
        if source == .camera {
            let camera = UIImagePickerController()
            camera.sourceType = .camera
            camera.delegate = context.coordinator
            return camera
        }
        var config = PHPickerConfiguration()
        config.selectionLimit = 1
        config.filter = .images
        let library = PHPickerViewController(configuration: config)
        library.delegate = context.coordinator
        return library
    }

    func updateUIViewController(_ controller: UIViewController, context: Context) {}
    func makeCoordinator() -> Coordinator { Coordinator(picker: self) }

    @MainActor
    final class Coordinator: NSObject, PHPickerViewControllerDelegate, UIImagePickerControllerDelegate,
                             UINavigationControllerDelegate {
        private let picker: PhotoPicker
        init(picker: PhotoPicker) { self.picker = picker }

        func picker(_ picker: PHPickerViewController, didFinishPicking results: [PHPickerResult]) {
            self.picker.dismiss()
            guard let result = results.first else { return }
            result.itemProvider.loadDataRepresentation(forTypeIdentifier: UTType.image.identifier) { data, _ in
                Task { @MainActor in self.finish(data.flatMap { UIImage(data: $0) }) }
            }
        }

        func imagePickerControllerDidCancel(_ picker: UIImagePickerController) { self.picker.dismiss() }
        func imagePickerController(_ picker: UIImagePickerController,
                                   didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]) {
            self.picker.dismiss()
            finish(info[.originalImage] as? UIImage)
        }

        private func finish(_ image: UIImage?) {
            guard let image else { picker.onPick(.failure(CafeError.input("写真を読み込めませんでした。"))); return }
            let size = image.size
            let ratio = min(1, 2400 / max(size.width, size.height))
            let target = CGSize(width: size.width * ratio, height: size.height * ratio)
            let format = UIGraphicsImageRendererFormat()
            format.scale = 1
            format.opaque = true
            let data = UIGraphicsImageRenderer(size: target, format: format).jpegData(withCompressionQuality: 0.88) { context in
                UIColor.white.setFill()
                context.fill(CGRect(origin: .zero, size: target))
                image.draw(in: CGRect(origin: .zero, size: target))
            }
            picker.onPick(.success(data))
        }
    }
}
