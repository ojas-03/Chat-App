using Orvyx.Models.DTOs;

namespace Orvyx.Hubs;

/// <summary>Server-to-client events on the chat hub.</summary>
public interface IChatClient
{
    /// <summary>A message was sent to or by the user (sent to all of the user's devices).</summary>
    Task ReceiveMessage(MessageResponse message);

    /// <summary>A chat partner opened their first connection.</summary>
    Task UserOnline(Guid userId);

    /// <summary>A chat partner closed their last connection.</summary>
    Task UserOffline(Guid userId);

    /// <summary>A chat partner published a new identity key; re-verify and re-establish the E2EE session.</summary>
    Task IdentityKeyChanged(Guid userId);

    /// <summary>A chat partner published a key bundle (new, or after retiring the old one); sending to them may work again.</summary>
    Task BundlePublished(Guid userId);

    /// <summary>A chat partner asked you to resend messages they could not decrypt; fetch GET /api/messages/resend-requests.</summary>
    Task ResendRequested();
}
