import Foundation

enum Japan {
    static let timeZone = TimeZone(identifier: "Asia/Tokyo")!
    static let calendar: Calendar = {
        var result = Calendar(identifier: .gregorian)
        result.timeZone = timeZone
        return result
    }()
    static func date(_ input: String) -> Date? {
        if let value = try? Date(input, strategy: .iso8601) { return value }
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let value = formatter.date(from: input) { return value }
        formatter.timeZone = timeZone
        formatter.formatOptions = [.withFullDate, .withTime, .withColonSeparatorInTime, .withDashSeparatorInDate]
        return formatter.date(from: String(input.prefix(19)))
    }

    static func day(_ date: Date = Date()) -> String {
        let c = calendar.dateComponents([.year, .month, .day], from: date)
        return String(format: "%04d-%02d-%02d", c.year!, c.month!, c.day!)
    }

    static func dayLabel(_ date: Date) -> String {
        let c = calendar.dateComponents([.year, .month, .day, .weekday], from: date)
        let weekday = ["日", "月", "火", "水", "木", "金", "土"][c.weekday! - 1]
        return "\(c.year!)年\(c.month!)月\(c.day!)日（\(weekday)）"
    }

    static func clock(_ date: Date) -> String {
        let c = calendar.dateComponents([.hour, .minute], from: date)
        return String(format: "%02d:%02d", c.hour!, c.minute!)
    }

    static func timestamp(_ date: Date) -> String {
        "\(day(date).replacingOccurrences(of: "-", with: "/")) \(clock(date))"
    }
}

func yen(_ amount: Int) -> String {
    let digits = amount.magnitude.formatted(.number.locale(Locale(identifier: "ja_JP")))
    return amount < 0 ? "−¥\(digits)" : "¥\(digits)"
}

func wholeYen(_ text: String, signed: Bool = false) -> Int? {
    var digits = text.precomposedStringWithCompatibilityMapping.filter { !$0.isWhitespace && !",¥円".contains($0) }
    let negative = digits.hasPrefix("-") || digits.hasPrefix("−")
    if signed, negative || digits.hasPrefix("+") { digits.removeFirst() }
    guard digits.allSatisfy({ $0.isASCII && $0.isNumber }), let amount = Int(digits),
          amount <= Int.max / 1_000_000 else { return nil }
    return negative ? -amount : amount
}

struct MenuSearch: Equatable {
    private static let readings: [Character: [(String, String)]] = {
        guard let url = Bundle.main.url(forResource: "kanjiReadings", withExtension: "json"),
              let dict = try? JSONDecoder().decode([String: String].self, from: Data(contentsOf: url))
        else { return [:] }
        let words = dict.filter { !$0.key.isEmpty }.map { ($0.key, $0.value) }.sorted { $0.0.count > $1.0.count }
        return Dictionary(grouping: words) { $0.0.first! }
    }()

    private static let large = Dictionary(uniqueKeysWithValues: zip("ぁぃぅぇぉっゃゅょゎゕゖ", "あいうえおつやゆよわかけ"))
    let folded: String
    let phonetic: String

    static func fold(_ text: String) -> String {
        var result = ""
        for scalar in text.decomposedStringWithCompatibilityMapping.lowercased().unicodeScalars {
            if CharacterSet.whitespacesAndNewlines.contains(scalar) || "ー-‐・\u{3099}\u{309A}".unicodeScalars.contains(scalar) {
                continue
            }
            let character = Character((0x30A1...0x30F6).contains(scalar.value)
                                      ? Unicode.Scalar(scalar.value - 0x60)! : scalar)
            result.append(large[character] ?? character)
        }
        return result
    }

    init(_ text: String) {
        folded = Self.fold(text)
        var reading = ""
        var rest = text[...]
        while let first = rest.first {
            if let match = Self.readings[first]?.first(where: { rest.hasPrefix($0.0) }) {
                reading += match.1
                rest = rest.dropFirst(match.0.count)
            } else {
                reading.append(rest.removeFirst())
            }
        }
        phonetic = Self.fold(reading)
    }

    func matches(_ query: String) -> Bool {
        let needle = Self.fold(query)
        return needle.isEmpty || folded.contains(needle) || phonetic.contains(needle)
    }
}
