using System;
using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace Orvyx.Data.Migrations
{
    /// <inheritdoc />
    public partial class AddResendRequests : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.CreateTable(
                name: "resend_requests",
                schema: "orvyx",
                columns: table => new
                {
                    message_id = table.Column<Guid>(type: "uuid", nullable: false),
                    requester_id = table.Column<Guid>(type: "uuid", nullable: false),
                    sender_id = table.Column<Guid>(type: "uuid", nullable: false),
                    created_at = table.Column<DateTime>(type: "timestamp with time zone", nullable: false),
                    unavailable_at = table.Column<DateTime>(type: "timestamp with time zone", nullable: true)
                },
                constraints: table =>
                {
                    table.PrimaryKey("pk_resend_requests", x => x.message_id);
                    table.ForeignKey(
                        name: "fk_resend_requests_messages_message_id",
                        column: x => x.message_id,
                        principalSchema: "orvyx",
                        principalTable: "messages",
                        principalColumn: "id",
                        onDelete: ReferentialAction.Cascade);
                    table.ForeignKey(
                        name: "fk_resend_requests_users_requester_id",
                        column: x => x.requester_id,
                        principalSchema: "orvyx",
                        principalTable: "users",
                        principalColumn: "id",
                        onDelete: ReferentialAction.Cascade);
                    table.ForeignKey(
                        name: "fk_resend_requests_users_sender_id",
                        column: x => x.sender_id,
                        principalSchema: "orvyx",
                        principalTable: "users",
                        principalColumn: "id",
                        onDelete: ReferentialAction.Cascade);
                });

            migrationBuilder.CreateIndex(
                name: "ix_resend_requests_requester_id",
                schema: "orvyx",
                table: "resend_requests",
                column: "requester_id");

            migrationBuilder.CreateIndex(
                name: "ix_resend_requests_sender_id_unavailable_at",
                schema: "orvyx",
                table: "resend_requests",
                columns: new[] { "sender_id", "unavailable_at" });
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropTable(
                name: "resend_requests",
                schema: "orvyx");
        }
    }
}
