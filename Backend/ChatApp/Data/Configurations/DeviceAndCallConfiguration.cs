using ChatApp.Models.Entities;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata.Builders;

namespace ChatApp.Data.Configurations;

public sealed class DeviceTokenConfiguration : IEntityTypeConfiguration<DeviceToken>
{
    public void Configure(EntityTypeBuilder<DeviceToken> builder)
    {
        builder.Property(d => d.Token).HasMaxLength(512);
        builder.Property(d => d.Platform).HasMaxLength(20);

        builder.HasOne(d => d.User)
            .WithMany()
            .HasForeignKey(d => d.UserId)
            .OnDelete(DeleteBehavior.Cascade);

        builder.HasIndex(d => new { d.UserId, d.Token }).IsUnique();
    }
}

public sealed class CallSessionConfiguration : IEntityTypeConfiguration<CallSession>
{
    public void Configure(EntityTypeBuilder<CallSession> builder)
    {
        builder.Property(c => c.CallType).HasMaxLength(20);
        builder.Property(c => c.Status).HasMaxLength(30);

        builder.HasOne(c => c.Caller)
            .WithMany()
            .HasForeignKey(c => c.CallerId)
            .OnDelete(DeleteBehavior.Cascade);

        builder.HasIndex(c => new { c.CallerId, c.StartedAt }).IsDescending(false, true);
    }
}

public sealed class CallParticipantConfiguration : IEntityTypeConfiguration<CallParticipant>
{
    public void Configure(EntityTypeBuilder<CallParticipant> builder)
    {
        builder.Property(cp => cp.ResponseStatus).HasMaxLength(20);

        builder.HasOne(cp => cp.Call)
            .WithMany(c => c.Participants)
            .HasForeignKey(cp => cp.CallId)
            .OnDelete(DeleteBehavior.Cascade);

        builder.HasOne(cp => cp.User)
            .WithMany()
            .HasForeignKey(cp => cp.UserId)
            .OnDelete(DeleteBehavior.Cascade);

        builder.HasIndex(cp => new { cp.CallId, cp.UserId }).IsUnique();
        builder.HasIndex(cp => cp.UserId);
    }
}
