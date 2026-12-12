using ChatApp.Common;
using ChatApp.Models.Entities;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata.Builders;

namespace ChatApp.Data.Configurations;

public sealed class MessageConfiguration : IEntityTypeConfiguration<Message>
{
    public void Configure(EntityTypeBuilder<Message> builder)
    {
        builder.ToTable(t =>
        {
            t.HasCheckConstraint("ck_messages_has_content", "text IS NOT NULL OR image_url IS NOT NULL");
            t.HasCheckConstraint("ck_messages_not_to_self", "sender_id <> receiver_id");
        });

        builder.Property(m => m.Text).HasMaxLength(ValidationLimits.MessageTextMaxLength);
        builder.Property(m => m.ImageUrl).HasMaxLength(ValidationLimits.UrlMaxLength);

        builder.HasOne(m => m.Sender)
            .WithMany(u => u.SentMessages)
            .HasForeignKey(m => m.SenderId)
            .OnDelete(DeleteBehavior.Cascade);

        builder.HasOne(m => m.Receiver)
            .WithMany(u => u.ReceivedMessages)
            .HasForeignKey(m => m.ReceiverId)
            .OnDelete(DeleteBehavior.Cascade);

        // One index per direction serves both halves of the conversation query and the
        // (created_at, id) keyset pagination.
        builder.HasIndex(m => new { m.SenderId, m.ReceiverId, m.CreatedAt, m.Id })
            .IsDescending(false, false, true, true);
        builder.HasIndex(m => new { m.ReceiverId, m.SenderId, m.CreatedAt, m.Id })
            .IsDescending(false, false, true, true);
    }
}
