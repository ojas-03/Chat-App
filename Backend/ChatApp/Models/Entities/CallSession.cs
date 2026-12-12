namespace ChatApp.Models.Entities;

/// <summary>Voice/video call record. Schema only; not used by any endpoint yet.</summary>
public class CallSession
{
    public Guid Id { get; set; }
    public Guid CallerId { get; set; }
    public string CallType { get; set; } = "audio";
    public string Status { get; set; } = "initiated";
    public DateTime StartedAt { get; set; }
    public DateTime? EndedAt { get; set; }

    public User Caller { get; set; } = null!;
    public ICollection<CallParticipant> Participants { get; set; } = [];
}
