namespace Orvyx.Models.Entities;

/// <summary>A receiver's request that the original sender re-encrypt and resend a message it could not decrypt.</summary>
public class ResendRequest : IHasCreatedAt
{
    public Guid MessageId { get; set; }
    public Guid RequesterId { get; set; }
    public Guid SenderId { get; set; }
    public DateTime CreatedAt { get; set; }

    /// <summary>Set when the sender can no longer provide the message.</summary>
    public DateTime? UnavailableAt { get; set; }

    public Message Message { get; set; } = null!;
    public User Requester { get; set; } = null!;
    public User Sender { get; set; } = null!;
}
