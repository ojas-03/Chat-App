namespace ChatApp.Models.Entities;

/// <summary>Push-notification device registration. Schema only; not used by any endpoint yet.</summary>
public class DeviceToken
{
    public Guid Id { get; set; }
    public Guid UserId { get; set; }
    public required string Token { get; set; }
    public required string Platform { get; set; }
    public DateTime LastActive { get; set; }

    public User User { get; set; } = null!;
}
