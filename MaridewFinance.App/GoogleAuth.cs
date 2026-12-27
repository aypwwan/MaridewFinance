using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Net;
using System.Net.Http;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;

namespace MaridewFinance.App
{
    /// <summary>What a successful Google sign-in returns.</summary>
    public sealed class GoogleIdentity
    {
        public string Email { get; set; } = "";
        public string GoogleSub { get; set; } = "";
        public string Token { get; set; } = "";
        public bool Created { get; set; }
    }

    /// <summary>
    /// Desktop half of "Continue with Google". The sync worker brokers the
    /// OAuth flow (so the desktop, the web edition and the Android app share
    /// one OAuth client); this class opens the system browser with a loopback
    /// return address, waits for the one-time code, and exchanges it for the
    /// cloud session (bearer token) that the sign-in returns.
    /// </summary>
    public static class GoogleAuth
    {
        private const string SyncServer = "https://maridew-sync.maridew.workers.dev";

        private static readonly HttpClient Http = new()
        {
            Timeout = TimeSpan.FromSeconds(30)
        };

        /// <summary>
        /// Runs the Google sign-in flow. Opens the default browser, waits up to
        /// 5 minutes for Google to return to the loopback listener, then
        /// exchanges the one-time code for the cloud session.
        /// </summary>
        public static async Task<(bool Ok, string Error, GoogleIdentity? Identity)> SignInAsync()
        {
            var enabled = await GoogleEnabledAsync();
            if (enabled == null)
            {
                return (false, "Could not reach the sync server. Check your internet connection.", null);
            }
            if (enabled == false)
            {
                return (false, "Google sign-in is not set up on the sync server yet. See sync-worker/README.md.", null);
            }

            TcpListener listener;
            try
            {
                listener = new TcpListener(IPAddress.Loopback, 0);
                listener.Start();
            }
            catch (Exception ex)
            {
                return (false, "Could not start Google sign-in: " + ex.Message, null);
            }

            try
            {
                var port = ((IPEndPoint)listener.LocalEndpoint).Port;
                var redirect = $"http://127.0.0.1:{port}/google-callback";
                var state = Convert.ToHexString(RandomNumberGenerator.GetBytes(16)).ToLowerInvariant();
                var startUrl = $"{SyncServer}/auth/google/start?redirect={Uri.EscapeDataString(redirect)}&state={Uri.EscapeDataString(state)}";

                try
                {
                    Process.Start(new ProcessStartInfo(startUrl) { UseShellExecute = true });
                }
                catch
                {
                    return (false, "Could not open your web browser for Google sign-in.", null);
                }

                string? code = null, googleError = null, returnedState = null;
                using var timeout = new CancellationTokenSource(TimeSpan.FromMinutes(5));
                try
                {
                    while (code == null && googleError == null)
                    {
                        using var client = await listener.AcceptTcpClientAsync(timeout.Token);
                        using var stream = client.GetStream();

                        // Read until end of headers (the request line is all we need).
                        var buffer = new byte[8192];
                        var read = await stream.ReadAsync(buffer.AsMemory(), timeout.Token);
                        var requestText = Encoding.ASCII.GetString(buffer, 0, read);
                        var firstLine = requestText.Split('\n')[0].Trim();
                        var parts = firstLine.Split(' ');
                        var target = parts.Length > 1 ? parts[1] : "/";
                        var queryIndex = target.IndexOf('?');
                        var query = queryIndex >= 0
                            ? ParseQuery(target[(queryIndex + 1)..])
                            : new Dictionary<string, string>();

                        var isReturn = query.ContainsKey("google_code") || query.ContainsKey("google_error");
                        var html = isReturn
                            ? "<!DOCTYPE html><html><body style=\"font-family:system-ui,sans-serif;background:#090D16;color:#fff;display:flex;align-items:center;justify-content:center;height:100vh;margin:0\"><div style=\"text-align:center\"><h2>Maridew Finance</h2><p>You can close this tab and return to the app.</p></div></body></html>"
                            : "";
                        var bodyBytes = Encoding.UTF8.GetBytes(html);
                        var header = "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\n" +
                                     $"Content-Length: {bodyBytes.Length}\r\nConnection: close\r\n\r\n";
                        await stream.WriteAsync(Encoding.ASCII.GetBytes(header), timeout.Token);
                        await stream.WriteAsync(bodyBytes, timeout.Token);
                        await stream.FlushAsync(timeout.Token);

                        if (isReturn)
                        {
                            query.TryGetValue("google_code", out code);
                            query.TryGetValue("google_error", out googleError);
                            query.TryGetValue("state", out returnedState);
                        }
                    }
                }
                catch (OperationCanceledException)
                {
                    return (false, "Google sign-in timed out. Try again.", null);
                }
                catch (Exception ex)
                {
                    return (false, "Google sign-in failed: " + ex.Message, null);
                }

                if (!string.Equals(returnedState, state, StringComparison.Ordinal))
                {
                    return (false, "Google sign-in could not be verified. Try again.", null);
                }
                if (!string.IsNullOrEmpty(googleError))
                {
                    return (false, GoogleErrorText(googleError), null);
                }
                if (string.IsNullOrEmpty(code))
                {
                    return (false, "Google sign-in failed. Try again.", null);
                }

                return await ExchangeAsync(code);
            }
            finally
            {
                try { listener.Stop(); } catch { /* already stopped */ }
            }
        }

        /// <summary>
        /// PBKDF2-SHA256(password = Google account id, salt = "enc|username").
        /// Identical to the web edition's deriveGoogleEncKey so both apps read
        /// the same encrypted cloud blob for a Google account.
        /// </summary>
        public static byte[] DeriveEncKey(string googleSub, string username)
        {
            var salt = Encoding.UTF8.GetBytes("enc|" + (username ?? "").Trim().ToLowerInvariant());
            using var derive = new Rfc2898DeriveBytes(googleSub ?? "", salt, 150_000, HashAlgorithmName.SHA256);
            return derive.GetBytes(32);
        }

        /// <summary>True when configured, false when the server says it is off, null when unreachable.</summary>
        private static async Task<bool?> GoogleEnabledAsync()
        {
            try
            {
                using var res = await Http.GetAsync(SyncServer + "/auth/google/config");
                var text = await res.Content.ReadAsStringAsync();
                using var doc = JsonDocument.Parse(text);
                return doc.RootElement.TryGetProperty("enabled", out var enabled) && enabled.GetBoolean();
            }
            catch
            {
                return null;
            }
        }

        private static async Task<(bool Ok, string Error, GoogleIdentity? Identity)> ExchangeAsync(string code)
        {
            try
            {
                var content = new StringContent(
                    JsonSerializer.Serialize(new { code }),
                    Encoding.UTF8,
                    "application/json");
                using var res = await Http.PostAsync(SyncServer + "/auth/google/exchange", content);
                var text = await res.Content.ReadAsStringAsync();

                JsonDocument doc;
                try { doc = JsonDocument.Parse(text); }
                catch { return (false, "The sync server returned an unexpected reply.", null); }

                using (doc)
                {
                    var root = doc.RootElement;
                    if (root.TryGetProperty("ok", out var ok) && ok.ValueKind == JsonValueKind.True)
                    {
                        return (true, "", new GoogleIdentity
                        {
                            Email = root.TryGetProperty("email", out var em) ? (em.GetString() ?? "") : "",
                            GoogleSub = root.TryGetProperty("googleSub", out var sub) ? (sub.GetString() ?? "") : "",
                            Token = root.TryGetProperty("token", out var tk) ? (tk.GetString() ?? "") : "",
                            Created = root.TryGetProperty("created", out var cr) && cr.ValueKind == JsonValueKind.True
                        });
                    }
                    var error = root.TryGetProperty("error", out var er) ? (er.GetString() ?? "") : "";
                    return (false, string.IsNullOrEmpty(error) ? "Google sign-in failed." : error, null);
                }
            }
            catch
            {
                return (false, "Could not reach the sync server.", null);
            }
        }

        private static string GoogleErrorText(string code) => code switch
        {
            "not_configured" => "Google sign-in is not set up on the server yet.",
            "cancelled" => "Google sign-in was cancelled.",
            "password_account" => "An account with that email already exists. Sign in with your password.",
            "email_in_use" => "That email is linked to a different Google account.",
            "verify_failed" => "Google did not confirm your email address.",
            _ => "Google sign-in failed. Try again."
        };

        private static Dictionary<string, string> ParseQuery(string query)
        {
            var result = new Dictionary<string, string>(StringComparer.Ordinal);
            foreach (var pair in query.Split('&', StringSplitOptions.RemoveEmptyEntries))
            {
                var eq = pair.IndexOf('=');
                var key = eq >= 0 ? pair[..eq] : pair;
                var value = eq >= 0 ? pair[(eq + 1)..] : "";
                result[Uri.UnescapeDataString(key.Replace('+', ' '))] = Uri.UnescapeDataString(value.Replace('+', ' '));
            }
            return result;
        }
    }
}
