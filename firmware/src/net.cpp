#include "net.h"

#include <Arduino.h>
#include <ArduinoJson.h>
#include <WiFi.h>
#include <WiFiMulti.h>
#include <esp_http_client.h>
#include <atomic>
#include <memory>

// ESP-IDF に内蔵された認証局の一覧を使う。Arduino 側の同名のヘッダーが隠しているため、ここで宣言する
extern "C" esp_err_t esp_crt_bundle_attach(void* conf);

namespace {
constexpr int HTTP_TIMEOUT_MS = 8000, WIFI_TIMEOUT_MS = 10000;
constexpr size_t BODY_MAX = 16 * 1024;
constexpr uint32_t STUCK_MS = 120000;

struct Job { bool isCheck; CheckInfo info; mimamori::Request request; };

/** 通信のタスクが使うもの一式。begin で 1 回だけ作り、動いている間は残す */
struct Worker {
  NetConfig config;
  WiFiMulti wifi;
  QueueHandle_t jobs = xQueueCreate(1, sizeof(Job*)), results = xQueueCreate(1, sizeof(net::Result*));
  std::atomic<uint32_t> startedAt{0};
  std::atomic<bool> working{false};
};
Worker& worker() { static Worker w; return w; }

int http(const Worker& w, const std::string& path, const std::string* body, JsonDocument& out) {
  const std::string url = w.config.url + path, auth = "Bearer " + w.config.bearer;
  esp_http_client_config_t c = {};
  c.url = url.c_str();
  c.timeout_ms = HTTP_TIMEOUT_MS;
  c.crt_bundle_attach = esp_crt_bundle_attach;
  c.disable_auto_redirect = true;  // 転送先に鍵を送らない
  std::unique_ptr<esp_http_client, decltype(&esp_http_client_cleanup)> client(esp_http_client_init(&c), esp_http_client_cleanup);
  if (!client) return 0;
  esp_http_client_set_header(client.get(), "Authorization", auth.c_str());
  esp_http_client_set_header(client.get(), "Content-Type", "application/json");
  esp_http_client_set_method(client.get(), body ? HTTP_METHOD_POST : HTTP_METHOD_GET);
  const int length = body ? static_cast<int>(body->size()) : 0;
  if (esp_http_client_open(client.get(), length) != ESP_OK) return 0;
  if (length && esp_http_client_write(client.get(), body->data(), length) != length) return 0;
  if (esp_http_client_fetch_headers(client.get()) < 0) return 0;
  std::string text;
  char buffer[512];
  for (int n; text.size() < BODY_MAX && (n = esp_http_client_read(client.get(), buffer, sizeof buffer)) > 0;) text.append(buffer, n);
  const int status = esp_http_client_get_status_code(client.get());
  if (deserializeJson(out, text) && status >= 200 && status < 300) return 0;  // 途中で切れた応答は、失敗として送り直す
  return status;
}

std::string isoUtc(int64_t epochMs) {
  const time_t t = epochMs / 1000;
  tm parts;
  gmtime_r(&t, &parts);
  char text[32];
  strftime(text, sizeof text, "%Y-%m-%dT%H:%M:%SZ", &parts);
  return text;
}

net::Result perform(const Worker& w, const Job& job) {
  net::Result result{job.isCheck, false, job.request, {}, false};
  JsonDocument in, out;
  std::string body;
  if (job.isCheck) {
    in["firmware"] = MIMAMORI_VERSION;
    in["rssi"] = WiFi.RSSI();
    if (job.info.battery >= 0) in["battery"] = job.info.battery; else in["battery"] = nullptr;
    serializeJson(in, body);
    result.checkOk = http(w, "/v1/checks", &body, out) == 200;
    result.pressSound = out["press_sound"] | false;
    return result;
  }
  const auto& event = job.request.event;
  using Kind = mimamori::Request::Kind;
  if (job.request.kind == Kind::Create) {
    in["event_id"] = event.id;
    in["drill"] = event.drill;
    if (event.pressedEpochMs) in["pressed_at"] = isoUtc(event.pressedEpochMs); else in["pressed_at"] = nullptr;
    if (job.request.elapsedMs >= 0) in["elapsed_ms"] = job.request.elapsedMs; else in["elapsed_ms"] = nullptr;
    serializeJson(in, body);
    result.reply.status = http(w, "/v1/events", &body, out);
  } else if (job.request.kind == Kind::Nudge) {
    body = "{}";
    result.reply.status = http(w, "/v1/events/" + event.id + "/nudge", &body, out);
  } else {
    result.reply.status = http(w, "/v1/events/" + event.id, nullptr, out);
  }
  result.reply.state = out["state"] | "";
  const JsonArrayConst replies = out["replies"];
  if (replies.size()) result.reply.text = replies[replies.size() - 1]["text"] | "";
  return result;
}

void task(void*) {
  Worker& w = worker();
  for (;;) {
    Job* raw = nullptr;
    const bool got = xQueueReceive(w.jobs, &raw, pdMS_TO_TICKS(5000));
    w.startedAt = millis();
    w.working = true;
    if (WiFi.status() != WL_CONNECTED) w.wifi.run(WIFI_TIMEOUT_MS);  // 強い電波の順につなぐ
    if (got) {
      const std::unique_ptr<Job> job(raw);
      auto* result = new net::Result(perform(w, *job));
      xQueueSend(w.results, &result, portMAX_DELAY);
    }
    w.working = false;
  }
}

bool post(Job job) {
  Worker& w = worker();
  auto* copy = new Job(std::move(job));
  if (xQueueSend(w.jobs, &copy, 0) == pdTRUE) return true;
  delete copy;
  return false;
}
}  // namespace

void net::begin(const NetConfig& config) {
  Worker& w = worker();
  w.config = config;
  WiFi.persistent(false);
  WiFi.mode(WIFI_STA);
  WiFi.setSleep(false);
  for (const auto& [ssid, password] : config.wifi) w.wifi.addAP(ssid.c_str(), password.c_str());
  configTzTime("JST-9", "ntp.nict.jp", "time.cloudflare.com");
  xTaskCreatePinnedToCore(task, "net", 12 * 1024, nullptr, 1, nullptr, 0);
}

bool net::send(const mimamori::Request& request) { return post({false, {}, request}); }
bool net::check(const CheckInfo& info) { return post({true, info, {}}); }

bool net::take(Result& out) {
  Result* raw = nullptr;
  if (xQueueReceive(worker().results, &raw, 0) != pdTRUE) return false;
  const std::unique_ptr<Result> result(raw);
  out = *result;
  return true;
}

bool net::connected() { return WiFi.status() == WL_CONNECTED; }
bool net::stuck() { return worker().working && millis() - worker().startedAt > STUCK_MS; }
