namespace ChatApp.Models.Entities;

/// <summary>Participant in a <see cref="CallSession"/>. Schema only; not used by any endpoint yet.</summary>
public class CallParticipant
{
    public Guid Id { get; set; }
    public Guid CallId { get; set; }
    public Guid UserId { get; set; }
    public string ResponseStatus { get; set; } = "ringing";
    public DateTime? JoinedAt { get; set; }

    public CallSession Call { get; set; } = null!;
    public User User { get; set; } = null!;
}
