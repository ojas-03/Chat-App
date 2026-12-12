using ChatApp.Models.DTOs;
using ChatApp.Models.Entities;

namespace ChatApp.Models;

public static class Mappings
{
    public static UserProfileResponse ToProfileResponse(this User user) =>
        new(user.Id, user.Email, user.FullName, user.ProfilePicUrl, user.CreatedAt);

    public static MessageResponse ToResponse(this Message message) =>
        new(message.Id, message.SenderId, message.ReceiverId, message.Text, message.ImageUrl, message.CreatedAt);
}
