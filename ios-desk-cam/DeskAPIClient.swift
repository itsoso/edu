import Foundation

struct DeskPairResponse: Decodable {
    let session_id: String
    let camera_token: String
    let experiment_mode: String
}

struct DeskFrameResponse: Decodable {
    let ok: Bool
    let revision: Int?
    let problem_id: String?
    let blueprint_status: String?
}

struct DeskProblemBrief: Decodable {
    let problem_id: String
    let label: String
    let has_clean_frame: Bool
    let draft_frame_count: Int
}

struct DeskCameraCommand: Decodable {
    let id: String
    let action: String
}

struct DeskCameraStatusResponse: Decodable {
    let session_id: String
    let paused: Bool
    let ended: Bool
    let experiment_mode: String
    let problem: DeskProblemBrief?
    let pending_command: DeskCameraCommand?
}

enum DeskAPIError: LocalizedError {
    case invalidURL
    case httpStatus(Int, String)

    var errorDescription: String? {
        switch self {
        case .invalidURL: return "后端地址格式不正确"
        case .httpStatus(let code, let msg): return "请求失败 (\(code)): \(msg)"
        }
    }
}

final class DeskAPIClient {
    private let baseURL: String
    private let session: URLSession

    init(baseURL: String) {
        self.baseURL = baseURL.trimmingCharacters(in: .whitespacesAndNewlines).trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        let cfg = URLSessionConfiguration.default
        cfg.timeoutIntervalForRequest = 15
        cfg.waitsForConnectivity = false
        self.session = URLSession(configuration: cfg)
    }

    func pair(code: String) async throws -> DeskPairResponse {
        guard let url = URL(string: "\(baseURL)/api/desk/pair") else { throw DeskAPIError.invalidURL }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try JSONSerialization.data(withJSONObject: [
            "code": code.trimmingCharacters(in: .whitespacesAndNewlines).uppercased(),
            "client": "ios-native"
        ])
        let (data, resp) = try await session.data(for: req)
        try checkStatus(resp, data)
        return try JSONDecoder().decode(DeskPairResponse.self, from: data)
    }

    func uploadCleanFrame(sessionId: String, token: String, jpegData: Data) async throws -> DeskFrameResponse {
        try await uploadImage(
            path: "/api/desk/sessions/\(sessionId)/clean-frame",
            token: token,
            jpegData: jpegData,
            extraJSON: [:]
        )
    }

    func uploadDraftFrame(sessionId: String, token: String, jpegData: Data, hasNewStroke: Bool = true) async throws -> DeskFrameResponse {
        try await uploadImage(
            path: "/api/desk/sessions/\(sessionId)/draft-frame",
            token: token,
            jpegData: jpegData,
            extraJSON: ["has_new_stroke": hasNewStroke]
        )
    }

    func uploadPreviewFrame(sessionId: String, token: String, jpegData: Data) async throws -> DeskFrameResponse {
        try await uploadImage(
            path: "/api/desk/sessions/\(sessionId)/preview-frame",
            token: token,
            jpegData: jpegData,
            extraJSON: [:]
        )
    }

    func sendObservation(sessionId: String, token: String, event: String) async {
        guard let url = URL(string: "\(baseURL)/api/desk/sessions/\(sessionId)/observe") else { return }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue(token, forHTTPHeaderField: "X-Desk-Camera-Token")
        req.httpBody = try? JSONSerialization.data(withJSONObject: ["event": event])
        _ = try? await session.data(for: req)
    }

    func fetchCameraStatus(sessionId: String, token: String, ackCmdId: String? = nil) async throws -> DeskCameraStatusResponse {
        let query = ackCmdId.map { "?ack_cmd_id=\($0)" } ?? ""
        guard let url = URL(string: "\(baseURL)/api/desk/sessions/\(sessionId)/camera-status\(query)") else {
            throw DeskAPIError.invalidURL
        }
        var req = URLRequest(url: url)
        req.httpMethod = "GET"
        req.setValue(token, forHTTPHeaderField: "X-Desk-Camera-Token")
        let (data, resp) = try await session.data(for: req)
        try checkStatus(resp, data)
        return try JSONDecoder().decode(DeskCameraStatusResponse.self, from: data)
    }

    private func uploadImage(path: String, token: String, jpegData: Data, extraJSON: [String: Any]) async throws -> DeskFrameResponse {
        guard let url = URL(string: "\(baseURL)\(path)") else { throw DeskAPIError.invalidURL }
        var body = extraJSON
        body["image_b64"] = jpegData.base64EncodedString()
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue(token, forHTTPHeaderField: "X-Desk-Camera-Token")
        req.httpBody = try JSONSerialization.data(withJSONObject: body)
        let (data, resp) = try await session.data(for: req)
        try checkStatus(resp, data)
        return try JSONDecoder().decode(DeskFrameResponse.self, from: data)
    }

    private func checkStatus(_ resp: URLResponse, _ data: Data) throws {
        guard let http = resp as? HTTPURLResponse else { return }
        if !(200...299).contains(http.statusCode) {
            let text = String(data: data, encoding: .utf8) ?? ""
            throw DeskAPIError.httpStatus(http.statusCode, String(text.prefix(120)))
        }
    }
}
