# frozen_string_literal: true

# Read-only App Store Connect check. An accepted upload can still fail during processing.
require "base64"
require "json"
require "net/http"
require "openssl"

class AppStoreConnect
  def initialize(credentials)
    @key = OpenSSL::PKey.read(credentials.fetch("p8_pem"))
    @key_id = credentials.fetch("key_id")
    @issuer = credentials.fetch("issuer_id")
  end

  def get(path, query)
    uri = URI::HTTPS.build(host: "api.appstoreconnect.apple.com", path: "/v1/#{path}",
                           query: URI.encode_www_form(query))
    attempts = 0
    begin
      attempts += 1
      request = Net::HTTP::Get.new(uri)
      request["Authorization"] = "Bearer #{token}"
      result = Net::HTTP.start(uri.host, uri.port, use_ssl: true, open_timeout: 15, read_timeout: 30) do |http|
        http.request(request)
      end
      raise IOError, "App Store Connect HTTP #{result.code}" if result.code == "429" || result.code.to_i >= 500
      abort "App Store Connect #{path} returned HTTP #{result.code}" unless result.is_a?(Net::HTTPSuccess)
      JSON.parse(result.body)
    rescue Timeout::Error, SocketError, SystemCallError, IOError, JSON::ParserError
      raise if attempts >= 5
      sleep(2**attempts)
      retry
    end
  end

  private

  def encode(bytes)
    Base64.urlsafe_encode64(bytes, padding: false)
  end

  def token
    now = Time.now.to_i
    header = encode(JSON.generate(alg: "ES256", kid: @key_id, typ: "JWT"))
    claims = encode(JSON.generate(iss: @issuer, iat: now - 5, exp: now + 600, aud: "appstoreconnect-v1"))
    payload = "#{header}.#{claims}"
    signature = @key.sign("SHA256", payload)
    # JWS represents the two ES256 integers in fixed-width format.
    raw = OpenSSL::ASN1.decode(signature).value.map { |n| n.value.to_s(2).rjust(32, "\0") }.join
    "#{payload}.#{encode(raw)}"
  end
end

def verify(api, bundle, version, number)
  app = api.get("apps", "filter[bundleId]" => bundle, "limit" => 1).fetch("data").first
  abort "Staff app not found" unless app
  app_id = app.fetch("id")
  query = {
    "filter[app]" => app_id, "filter[version]" => number,
    "filter[preReleaseVersion.version]" => version, "filter[preReleaseVersion.platform]" => "IOS",
    "include" => "buildBetaDetail,betaGroups", "limit" => 1
  }
  previous = nil
  deadline = Time.now + 30 * 60
  while Time.now < deadline
    response = api.get("builds", query)
    build = response.fetch("data").first
    state = build&.dig("attributes", "processingState")
    included = response.fetch("included", [])
    beta = included.find { |item| item["type"] == "buildBetaDetails" }&.fetch("attributes")
    internal = beta&.fetch("internalBuildState", nil)
    external = beta&.fetch("externalBuildState", nil)
    groups = included.select { |item| item["type"] == "betaGroups" }
    status = "#{version} (#{number}) processing=#{state || 'WAITING'} internal=#{internal} external=#{external} groups=#{groups.size}"
    puts status if previous != status
    previous = status
    abort "Apple rejected the build" if %w[FAILED INVALID].include?(state)
    abort "Check TestFlight configuration" if %w[PROCESSING_EXCEPTION MISSING_EXPORT_COMPLIANCE EXPIRED].include?(internal)
    if state == "VALID" && %w[IN_BETA_TESTING READY_FOR_BETA_TESTING].include?(internal)
      puts "https://appstoreconnect.apple.com/apps/#{app_id}/testflight/ios/#{build.fetch('id')}"
      return if internal == "IN_BETA_TESTING"
      # Automatic group assignment may follow processing. Never create a group or invite new testers.
      auto = api.get("betaGroups", "filter[app]" => app_id, "limit" => 200).fetch("data").any? do |group|
        group.dig("attributes", "isInternalGroup") && group.dig("attributes", "hasAccessToAllBuilds")
      end
      unless auto
        puts "::warning::Ready for internal testing. Check manual group assignment in TestFlight."
        return
      end
    end
    sleep 20
  end
  abort "Processing still pending. Check App Store Connect before uploading again."
end

if $PROGRAM_NAME == __FILE__
  $stdout.sync = true
  credentials, bundle, version, number = ARGV
  verify(AppStoreConnect.new(JSON.parse(File.read(credentials))), bundle, version, number)
end
