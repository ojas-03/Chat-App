using System.Text.Json;

namespace Orvyx.Common;

public static class EnvelopeHeader
{
    /// <summary>True when the text is a v2 envelope (a JSON object with <c>"v": 2</c> and a string <c>to</c>).</summary>
    public static bool TryReadV2Recipient(string text, out string to)
    {
        to = string.Empty;
        try
        {
            using var doc = JsonDocument.Parse(text);
            var root = doc.RootElement;
            if (root.ValueKind != JsonValueKind.Object
                || !root.TryGetProperty("v", out var v) || v.ValueKind != JsonValueKind.Number
                || !v.TryGetInt32(out var version) || version != 2
                || !root.TryGetProperty("to", out var recipient) || recipient.ValueKind != JsonValueKind.String)
            {
                return false;
            }

            to = recipient.GetString()!;
            return true;
        }
        catch (JsonException)
        {
            return false;
        }
    }
}
