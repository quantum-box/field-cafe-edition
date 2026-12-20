import PhotosUI
import SwiftUI
import UniformTypeIdentifiers

struct MenuPhoto {
    enum Use {
        case product, extraction
        var types: [UTType] { [.jpeg, .png, .webP, self == .product ? .gif : .heic] }
    }

    let data: Data
    let contentType: String
    static let limit = 10 * 1024 * 1024

    init(_ data: Data, type: UTType = .jpeg, use: Use) throws {
        guard !data.isEmpty, data.count <= Self.limit else {
            throw CafeError.input("写真は 10 MB 以下のものを選んでください。")
        }
        guard use.types.contains(type), let mime = type.preferredMIMEType else {
            throw CafeError.input("この形式の画像は使えません。JPEG または PNG でお試しください。")
        }
        self.data = data
        contentType = mime
    }

    init(file url: URL, use: Use) throws {
        let access = url.startAccessingSecurityScopedResource()
        defer { if access { url.stopAccessingSecurityScopedResource() } }
        guard let size = try url.resourceValues(forKeys: [.fileSizeKey]).fileSize, size <= Self.limit else {
            throw CafeError.input("写真は 10 MB 以下のものを選んでください。")
        }
        let bytes = try Data(contentsOf: url)
        guard let source = CGImageSourceCreateWithData(bytes as CFData, nil),
              let identifier = CGImageSourceGetType(source), let type = UTType(identifier as String) else {
            throw CafeError.input("写真を読み込めませんでした。")
        }
        try self.init(bytes, type: type, use: use)
    }
}

enum PhotoSource: String, Identifiable {
    case camera, library
    var id: String { rawValue }
}

struct PhotoMenu: View {
    let title: String
    let use: MenuPhoto.Use
    let onPick: (Result<MenuPhoto, Error>) -> Void
    @State private var source: PhotoSource?
    @State private var pickingFile = false

    var body: some View {
        Menu {
            Button { source = .library } label: { Label("写真を選ぶ", systemImage: "photo.on.rectangle") }
            if UIImagePickerController.isSourceTypeAvailable(.camera) {
                Button { source = .camera } label: { Label("写真を撮る", systemImage: "camera") }
            }
            Button { pickingFile = true } label: { Label("ファイルを選ぶ", systemImage: "folder") }
        } label: { Label(title, systemImage: "photo") }
        .sheet(item: $source) { source in
            PhotoPicker(source: source) { result in
                onPick(Result { try MenuPhoto(result.get(), use: use) })
            }
        }
        .fileImporter(isPresented: $pickingFile, allowedContentTypes: use.types) { result in
            onPick(Result { try MenuPhoto(file: result.get(), use: use) })
        }
    }
}

struct PhotoPicker: UIViewControllerRepresentable {
    let source: PhotoSource
    var selectionLimit = 1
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
        config.selectionLimit = selectionLimit
        if selectionLimit > 1 { config.selection = .ordered }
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
        private var remaining: ArraySlice<PHPickerResult> = []
        init(picker: PhotoPicker) { self.picker = picker }

        func picker(_ picker: PHPickerViewController, didFinishPicking results: [PHPickerResult]) {
            // Load in selection order and avoid decoding ten full-size photos at once.
            remaining = results[...]
            loadNext()
        }

        private func loadNext() {
            guard let result = remaining.popFirst() else { self.picker.dismiss(); return }
            result.itemProvider.loadDataRepresentation(forTypeIdentifier: UTType.image.identifier) { data, _ in
                Task { @MainActor in
                    self.finish(data.flatMap { UIImage(data: $0) })
                    self.loadNext()
                }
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
