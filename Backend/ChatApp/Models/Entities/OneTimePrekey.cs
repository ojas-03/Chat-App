namespace ChatApp.Models.Entities;

public class OneTimePrekey : IHasCreatedAt
{
    public Guid Id { get; set; }
    public Guid BundleId { get; set; }
    public int KeyId { get; set; }
    public required string PublicKey { get; set; }
    public bool IsConsumed { get; set; }
    public DateTime? ConsumedAt { get; set; }
    public DateTime CreatedAt { get; set; }

    public PrekeyBundle Bundle { get; set; } = null!;
}
