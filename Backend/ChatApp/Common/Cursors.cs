using System.Buffers.Text;
using System.Globalization;
using System.Text;

namespace ChatApp.Common;

/// <summary>
/// Opaque keyset-pagination cursors. Clients pass back <c>nextCursor</c> unchanged; the format is
/// an implementation detail and may change.
/// </summary>
public readonly record struct MessageCursor(DateTime CreatedAt, Guid Id)
{
    public string Encode() => CursorEncoding.Encode($"{CreatedAt.Ticks}:{Id:N}");

    public static MessageCursor? Parse(string? cursor)
    {
        if (string.IsNullOrEmpty(cursor))
            return null;

        var parts = CursorEncoding.Decode(cursor).Split(':');
        if (parts.Length == 2
            && long.TryParse(parts[0], NumberStyles.None, CultureInfo.InvariantCulture, out var ticks)
            && ticks is >= 0 and <= 3155378975999999999 // DateTime.MaxValue.Ticks
            && Guid.TryParseExact(parts[1], "N", out var id))
        {
            return new MessageCursor(new DateTime(ticks, DateTimeKind.Utc), id);
        }

        throw CursorEncoding.Invalid();
    }
}

public readonly record struct TimestampCursor(DateTime Value)
{
    public string Encode() => CursorEncoding.Encode(Value.Ticks.ToString(CultureInfo.InvariantCulture));

    public static TimestampCursor? Parse(string? cursor)
    {
        if (string.IsNullOrEmpty(cursor))
            return null;

        return long.TryParse(CursorEncoding.Decode(cursor), NumberStyles.None, CultureInfo.InvariantCulture, out var ticks)
               && ticks is >= 0 and <= 3155378975999999999
            ? new TimestampCursor(new DateTime(ticks, DateTimeKind.Utc))
            : throw CursorEncoding.Invalid();
    }
}

internal static class CursorEncoding
{
    public static string Encode(string value) => Base64Url.EncodeToString(Encoding.UTF8.GetBytes(value));

    public static string Decode(string cursor)
    {
        try
        {
            return Encoding.UTF8.GetString(Base64Url.DecodeFromChars(cursor));
        }
        catch (FormatException)
        {
            throw Invalid();
        }
    }

    public static BadRequestException Invalid() => new("The pagination cursor is invalid.");
}
