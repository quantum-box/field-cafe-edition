import CryptoKit
import Foundation
import Security

/// Keep the same service and account names so a TestFlight update can resume an existing session.
struct Keychain {
    let service: String

    init(service: String = "app.txcloud.fieldcafe.staff") { self.service = service }

    enum Account: String {
        case refresh = "cognito-refresh-token"
        case tenant = "selected-tenant"
        case pins = "pinned-tenants"
    }

    private func query(_ account: Account) -> [String: Any] {
        [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service,
         kSecAttrAccount as String: account.rawValue]
    }

    func read(_ account: Account) -> Data? {
        var q = query(account)
        q[kSecReturnData as String] = true
        var found: CFTypeRef?
        guard SecItemCopyMatching(q as CFDictionary, &found) == errSecSuccess else { return nil }
        return found as? Data
    }

    @discardableResult
    func save(_ data: Data?, as account: Account) -> Bool {
        let q = query(account)
        guard let data else {
            let result = SecItemDelete(q as CFDictionary)
            return result == errSecSuccess || result == errSecItemNotFound
        }
        let values: [String: Any] = [kSecValueData as String: data,
                                     kSecAttrAccessible as String: kSecAttrAccessibleWhenUnlockedThisDeviceOnly]
        let status = SecItemUpdate(q as CFDictionary, values as CFDictionary)
        if status == errSecItemNotFound {
            return SecItemAdd(q.merging(values) { _, new in new } as CFDictionary, nil) == errSecSuccess
        }
        return status == errSecSuccess
    }

    var refreshToken: String? { read(.refresh).flatMap { String(data: $0, encoding: .utf8) }?.nonBlank }
    var selected: Tenant? { read(.tenant).flatMap { try? decode($0) } }
    var pinned: [String] { read(.pins).flatMap { try? decode($0) } ?? [] }
}

/// This version owns a separate cache. Never reinterpret the previous app's private cache keys.
struct StaffCache: Sendable {
    let root: URL

    init(folder: String = "FieldCafeStaff") {
        root = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
            .appendingPathComponent(folder, isDirectory: true)
    }

    private func file(_ key: String, _ tenant: Tenant) -> URL {
        let hash = SHA256.hash(data: Data("\(tenant.id)/\(key)".utf8))
        return root.appendingPathComponent(hash.map { String(format: "%02x", $0) }.joined())
    }

    func read<T: Decodable>(_ key: String, for tenant: Tenant) -> T? {
        guard let data = try? Data(contentsOf: file(key, tenant)) else { return nil }
        return try? decode(data)
    }

    func write(_ value: some Encodable, key: String, for tenant: Tenant) {
        guard let data = try? JSONEncoder().encode(value) else { return }
        try? FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        try? data.write(to: file(key, tenant), options: [.atomic, .completeFileProtection])
    }

    func clear() { try? FileManager.default.removeItem(at: root) }
}

extension String {
    var trimmed: String { trimmingCharacters(in: .whitespacesAndNewlines) }
    var nonBlank: String? { trimmed.isEmpty ? nil : trimmed }
}
